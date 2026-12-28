// Child-node generic skeleton phase 1 (2026-12-28): registration +
// one-time install token, per-node scoped tokens (rotation overlap,
// revocation), per-node protector re-encryption, stock backfill
// progress/idempotency, receipt-gated D1 rendering with byte-
// identical JP equivalence, degraded auto-removal + alert, alias
// retire guard, Admin capability/fresh-MFA gating, relay whitelist,
// agent helpers. Synthetic fixture D1 only; no production, no real
// tokens/keys (all values generated in-test).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  compareVersions, versionBehind, secretSizeGate, slimProxyConfig,
  mergeOwnedServers, estimateQuotaBurn, receiptsComplete,
  effectiveNodeState, d1OwnedChannels, evaluateDegradedNodes,
  listNodesHealth,
} from "../src/node-skeleton.mjs";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";
import {
  handleNodeBackfillRun, handleNodeConfig, handleNodeEnroll,
  handleNodeReceipt,
} from "../src/node-agent-routes.mjs";
import { handleCredentialMaterialSync }
  from "../src/portal-subscription-routes.mjs";
import { resolveRelayMoneyRoute, relayForwardHeaders }
  from "../src/relay-money-entry.mjs";
import { generateClashSubscription }
  from "../../../server/services/clash-subscription.mjs";
import { createPortalTotpSecretProtector }
  from "../../../shared/domain/security/portal-totp-verifier.mjs";
import {
  listenerReceipt, markerFresh, parseListeningPorts,
  resolveSkeletonAgentConfig, runSkeletonAgentOnce,
} from "../../../agent/node-skeleton-agent.mjs";

globalThis.crypto ??= webcrypto;

const PROTECTOR_KEY = "ab".repeat(32);
// Wall-clock based: node-facing handlers stamp receipts with real
// time, so the fixture clock must agree with them.
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

const JP = "node-vultr-jp-01";
const JP_CHANNELS = [
  "channel-vultr-jp-01-vless-reality-tcp",
  "channel-vultr-jp-01-hy2",
  "channel-vultr-jp-01-tuic",
];
const SIM = "node-sim-01";
const SIM_CHANNELS = [
  "channel-sim-01-vless-reality-tcp",
  "channel-sim-01-hy2",
  "channel-sim-01-tuic",
];

function serverConfig(channelRef, protocol, port, extra = {}) {
  return {
    id: channelRef.replaceAll("-", "_"),
    name: channelRef,
    displayName: `Sim ${protocol}`,
    protocol,
    type: protocol,
    host: "node.example.com",
    port,
    countryCode: "JP",
    region: "nrt",
    credentialMode: "per-order",
    channelPool: "stable",
    lifecycle: "active",
    status: "online",
    subscriptionBundleRef: "sim-bundle",
    strategyPriority: port,
    ...(protocol === "vless" ? {
      uuid: "00000000-0000-4000-8000-000000000001",
      network: "tcp", tls: true, flow: "xtls-rprx-vision",
      serverName: "node.example.com",
      realityOpts: {
        publicKey: "A".repeat(43), shortId: "0123abcd",
      },
      clientFingerprint: "chrome",
    } : {}),
    ...(protocol === "hysteria2" ? {
      password: "placeholder", sni: "node.example.com", alpn: ["h3"],
    } : {}),
    ...(protocol === "tuic" ? {
      uuid: "00000000-0000-4000-8000-000000000002",
      password: "placeholder", sni: "node.example.com",
      alpn: ["h3"], congestionController: "bbr",
    } : {}),
    ...extra,
  };
}
function channelsInput(channelRefs) {
  const protocols = ["vless", "hysteria2", "tuic"];
  return channelRefs.map((channelRef, index) => ({
    channelRef,
    protocol: protocols[index],
    priority: 10 + index,
    serverConfig: serverConfig(channelRef, protocols[index], 8443 + index),
  }));
}

const CARRIER_DDL = [
  `CREATE TABLE platform_entitlements (
     id TEXT PRIMARY KEY, account_id TEXT, status TEXT,
     plan TEXT, traffic_limit_bytes INTEGER,
     valid_from TEXT, valid_until TEXT)`,
  `CREATE TABLE subscription_tenants (
     id TEXT PRIMARY KEY, status TEXT, expires_at TEXT)`,
  `CREATE TABLE platform_portal_access_requests (
     id TEXT PRIMARY KEY, entitlement_ref TEXT, tenant_id TEXT,
     portal_user_ref TEXT, status TEXT)`,
  `CREATE TABLE platform_portal_edge_credentials (
     request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
     edge_material_digest TEXT, ordinal INTEGER,
     PRIMARY KEY (request_id, edge_channel_ref))`,
  `CREATE TABLE subscription_credential_materials (
     credential_ref TEXT PRIMARY KEY, material_digest TEXT,
     protected_material TEXT, created_at TEXT, updated_at TEXT)`,
];

async function setup(t, { carriers = 3 } = {}) {
  const f = await fixture(t);
  // Carrier tables first: 0039 rebuilds platform_ops_alerts
  // (DROP+RENAME), which makes SQLite reparse every trigger body;
  // the fixture guard trigger references platform_entitlements
  // (present in production, absent in the fixture schema).
  await f.db.batch([
    ...CARRIER_DDL,
    `CREATE TABLE IF NOT EXISTS checkout_fixture_legacy_mode (
       account_id TEXT, entitlement_id TEXT, mode TEXT,
       version INTEGER, purchase_allowed INTEGER)`,
  ].map((sql) => f.db.prepare(sql)));
  for (const name of ["0009_subscription_metering_slice.sql",
    "0036_node_traffic_metering_slice.sql",
    "0039_node_skeleton_phase1.sql"]) {
    const sql = await readFile(
      new URL("../migrations/" + name, import.meta.url), "utf8");
    await f.db.batch(
      splitMigrationStatements(sql).map((s) => f.db.prepare(s)));
  }
  try {
    await f.db.prepare(
      "ALTER TABLE platform_accounts ADD COLUMN metadata_json TEXT",
    ).run();
  } catch { /* column exists */ }
  await f.db.prepare(
    `UPDATE platform_accounts SET metadata_json = ?
      WHERE id = 'acct'`,
  ).bind(JSON.stringify({ node_role: "super_admin" })).run();
  // Carriers: delivered requests with active entitlement + tenant.
  const statements = [];
  for (let i = 1; i <= carriers; i += 1) {
    statements.push(f.db.prepare(
      `INSERT INTO platform_entitlements VALUES
         (?, 'acct', 'active', 'plan50', 1000, ?, ?)`,
    ).bind(`ent-${i}`, iso(NOW - 86400000), iso(NOW + 30 * 86400000)));
    statements.push(f.db.prepare(
      "INSERT INTO subscription_tenants VALUES (?, 'active', ?)",
    ).bind(`tenant-${i}`, iso(NOW + 30 * 86400000)));
    statements.push(f.db.prepare(
      `INSERT INTO platform_portal_access_requests VALUES
         (?, ?, ?, 'acct', 'delivered')`,
    ).bind(`req-${i}`, `ent-${i}`, `tenant-${i}`));
  }
  if (statements.length) await f.db.batch(statements);
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: PROTECTOR_KEY,
    CONTROL_PLANE_WRITE_TOKEN: "synthetic-global-token-0001",
  };
  const actor = {
    subject: "admin-1", accountRef: "acct", scopes: ["wallet.write"],
    authTime: Math.floor(NOW / 1000) - 60,
    expiresAt: Math.floor(NOW / 1000) + 3600,
  };
  const options = { now: NOW, sessionValidator: async () => ({ actor }) };
  const admin = async (path, init = {}, optionsOverride) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, {
        ...init,
        headers: { "content-type": "application/json", ...(init.headers ?? {}) },
      }),
      env, optionsOverride ?? options);
    return { status: response.status, body: await response.json() };
  };
  const post = (path, body, optionsOverride) => admin(path, {
    method: "POST", body: JSON.stringify(body ?? {}),
  }, optionsOverride);
  return { ...f, env, actor, options, admin, post };
}

async function registerSim(ctx) {
  const res = await ctx.post("/api/admin/platform/nodes", {
    nodeRef: SIM, displayName: "Sim Node", providerRef: "provider-sim",
    regionRef: "region-sim", countryCode: "JP",
    monthlyQuotaBytes: 1000000000000,
    channels: channelsInput(SIM_CHANNELS),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}
async function enroll(ctx, installToken) {
  const response = await handleNodeEnroll(new Request(
    "https://worker.test/v1/internal/node/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        installToken,
        versions: { agent: "1.0.0", protocol: "1.0.0" },
      }),
    }), ctx.env);
  return { status: response.status, body: await response.json() };
}
async function receipt(ctx, token, kind, ok = true) {
  const response = await handleNodeReceipt(new Request(
    "https://worker.test/v1/internal/node/receipts", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ kind, ok }),
    }), ctx.env);
  return { status: response.status, body: await response.json() };
}

test("pure: versions, secret gate, slimming, quota burn, receipts", () => {
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
  assert.equal(compareVersions("agent/2", "2.0"), 0);
  assert.equal(compareVersions("unknown", "1.0"), null);
  assert.ok(versionBehind("1.0.0", "1.1.0"));
  assert.ok(!versionBehind("unknown", "1.1.0"));
  assert.ok(!versionBehind("1.0.0", null));
  assert.equal(secretSizeGate("x".repeat(5100)).ok, true);
  assert.equal(secretSizeGate("x".repeat(5101)).ok, false);
  const slim = slimProxyConfig({
    servers: [{ name: "a" }, { name: "b" }], other: 1,
  }, ["a"]);
  assert.deepEqual(slim.config.servers, [{ name: "b" }]);
  assert.equal(slim.config.other, 1);
  const burn = estimateQuotaBurn({
    usedBytes: 500, quotaBytes: 1000,
    cycleStartMs: NOW - 10 * 86400000, cycleEndMs: NOW + 20 * 86400000,
    nowMs: NOW,
  });
  assert.equal(burn.percentUsed, 50);
  assert.equal(burn.projectedExhaustionAt, iso(NOW + 10 * 86400000));
  assert.equal(estimateQuotaBurn({
    usedBytes: null, quotaBytes: 0, nowMs: NOW,
  }).percentUsed, null);
  const row = {
    state: "ready", heartbeat_at: iso(NOW - 16 * 60000),
    listener_receipt_at: iso(NOW), sync_receipt_at: iso(NOW),
    metering_receipt_at: iso(NOW),
  };
  assert.ok(receiptsComplete(row, NOW));
  assert.equal(effectiveNodeState(row, NOW), "degraded");
});

test("pure: mergeOwnedServers gating + order preservation", () => {
  const secret = [{ name: "bwh" }, { name: "jp" }, { name: "other" }];
  const ready = [{
    channelRef: "jp", server: { name: "jp", d1: true },
    ready: true, authoritative: true, priority: 1,
  }];
  assert.deepEqual(mergeOwnedServers(secret, ready),
    [{ name: "bwh" }, { name: "jp", d1: true }, { name: "other" }]);
  const degraded = [{ ...ready[0], ready: false }];
  assert.deepEqual(mergeOwnedServers(secret, degraded),
    [{ name: "bwh" }, { name: "other" }]);
  const adoptedNotReady = [{ ...ready[0], ready: false, authoritative: false }];
  assert.deepEqual(mergeOwnedServers(secret, adoptedNotReady), secret);
  const appended = mergeOwnedServers(secret, [{
    channelRef: "new", server: { name: "new" },
    ready: true, authoritative: false, priority: 5,
  }, {
    channelRef: "pending", server: { name: "pending" },
    ready: false, authoritative: false, priority: 1,
  }]);
  assert.deepEqual(appended.map((s) => s.name),
    ["bwh", "jp", "other", "new"]);
});

test("simulated node full flow: register -> enroll -> backfill -> receipts -> ready -> render -> disable", async (t) => {
  const ctx = await setup(t);
  const registered = await registerSim(ctx);
  assert.equal(registered.state, "pending");
  assert.equal(registered.backfillTotal, 3);
  assert.match(registered.installToken, /^ninst_/);
  // Install token stored hashed only.
  const stored = await ctx.db.prepare(
    "SELECT token_hash FROM platform_node_install_tokens",
  ).first();
  assert.notEqual(stored.token_hash, registered.installToken);
  assert.match(stored.token_hash, /^[a-f0-9]{64}$/);

  const enrolled = await enroll(ctx, registered.installToken);
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  const node = enrolled.body.node;
  assert.match(node.apiToken, /^napi_/);
  assert.ok(node.protectorKey.length >= 32);
  // Second redeem of the same install token fails.
  assert.equal((await enroll(ctx, registered.installToken)).status, 401);

  // Backfill driven by the node itself, chunked, progress x/y.
  const runChunk = async (limit) => {
    const response = await handleNodeBackfillRun(new Request(
      "https://worker.test/v1/internal/node/backfill/run", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${node.apiToken}`,
        },
        body: JSON.stringify({ limit }),
      }), ctx.env);
    return { status: response.status, body: await response.json() };
  };
  const first = await runChunk(2);
  assert.equal(first.body.backfill.done, 2);
  assert.equal(first.body.backfill.state, "running");
  const second = await runChunk(2);
  assert.equal(second.body.backfill.done, 3);
  assert.equal(second.body.backfill.state, "done");
  const materials = await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM subscription_credential_materials",
  ).first();
  assert.equal(materials.n, 9);
  // Idempotent re-run: new job converges with zero new material.
  const again = await ctx.post(
    `/api/admin/platform/nodes/${SIM}/backfill`, {});
  assert.equal(again.status, 201);
  const rerun = await ctx.post(
    `/api/admin/platform/nodes/${SIM}/backfill/run`, { limit: 50 });
  assert.equal(rerun.body.state, "done");
  assert.equal(rerun.body.minted, 0);
  assert.equal((await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM subscription_credential_materials",
  ).first()).n, 9);

  // Not ready until all three receipts land.
  assert.equal((await receipt(ctx, node.apiToken, "listener"))
    .body.receipt.state, "syncing");
  assert.equal((await receipt(ctx, node.apiToken, "sync"))
    .body.receipt.state, "syncing");
  const ready = await receipt(ctx, node.apiToken, "metering");
  assert.equal(ready.body.receipt.state, "ready");
  assert.equal(ready.body.receipt.receiptsComplete, true);

  // D1 rendering includes the ready node; config pull works.
  const d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  assert.equal(d1.channels.filter((c) => c.ready).length, 3);
  const configResponse = await handleNodeConfig(new Request(
    "https://worker.test/v1/internal/node/config", {
      headers: { authorization: `Bearer ${node.apiToken}` },
    }), ctx.env);
  assert.equal(configResponse.status, 200);
  const configBody = await configResponse.json();
  assert.equal(configBody.node.channels.length, 3);
  assert.equal(configBody.node.backfill.state, "done");

  // Disable stops distribution; receipts refused while disabled.
  const disabled = await ctx.post(
    `/api/admin/platform/nodes/${SIM}/disable`, {});
  assert.equal(disabled.body.state, "disabled");
  assert.equal((await receipt(ctx, node.apiToken, "heartbeat")).status, 409);
  const d1After = await d1OwnedChannels(
    { db: ctx.db, env: ctx.env, now: NOW });
  assert.equal(d1After.channels.filter((c) => c.ready).length, 0);
  const registry = await ctx.db.prepare(
    "SELECT status FROM platform_edge_registered_nodes WHERE node_ref = ?",
  ).bind(SIM).first();
  assert.equal(registry.status, "disabled");
});

test("JP adopt: equivalence byte-identical, no interruption before ready", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  const jpServers = channelsInput(JP_CHANNELS)
    .map((channel) => channel.serverConfig);
  const bwhServer = serverConfig(
    "channel-vultr-a-vless-reality-tcp", "vless", 443,
    { displayName: "BWH VLESS" });
  const secretServers = [bwhServer, ...jpServers];
  await ctx.db.prepare(
    `INSERT INTO platform_edge_registered_nodes
       (node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
        image_manifest_ref, release_ref, lifecycle, status,
        first_boot_packet_ref, registered_at, updated_at, metadata_json)
     VALUES (?, 'provider-vultr', 'region-jp', 'data-plane', ?,
             'manual', 'manual', 'registered', 'active', 'manual', ?, ?, ?)`,
  ).bind(JP, JSON.stringify(JP_CHANNELS), iso(NOW), iso(NOW),
    JSON.stringify({ displayName: "JP Tokyo", autoIssuance: false })).run();
  const adopted = await ctx.post(`/api/admin/platform/nodes/${JP}/adopt`, {
    displayName: "JP Tokyo", countryCode: "JP",
    monthlyQuotaBytes: 1000000000000,
    channels: channelsInput(JP_CHANNELS),
  });
  assert.equal(adopted.status, 201, JSON.stringify(adopted.body));
  assert.equal(adopted.body.state, "syncing");
  // Before ready: secret entries keep rendering (adopted, not
  // authoritative) -- merged output equals the secret package.
  let d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  let merged = mergeOwnedServers(secretServers, d1.channels);
  assert.deepEqual(merged, secretServers);
  // Enroll + receipts -> ready -> D1 entries replace secret entries
  // in place; rendered YAML byte-identical to secret-only rendering.
  const enrolled = await enroll(ctx, adopted.body.installToken);
  const token = enrolled.body.node.apiToken;
  for (const kind of ["listener", "sync", "metering"]) {
    await receipt(ctx, token, kind);
  }
  d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  assert.ok(d1.channels.every((c) => c.ready && c.authoritative));
  merged = mergeOwnedServers(secretServers, d1.channels);
  assert.deepEqual(merged, secretServers);
  const yamlSecret = generateClashSubscription({ servers: secretServers });
  const yamlD1 = generateClashSubscription({ servers: merged });
  assert.equal(yamlD1, yamlSecret);
  // Slimmed secret after D1 takeover keeps only the BWH entry and
  // passes the size gate.
  const slim = slimProxyConfig(
    { servers: secretServers }, JP_CHANNELS);
  assert.deepEqual(slim.config.servers, [bwhServer]);
  assert.ok(slim.gate.ok);
});

test("token rotation overlap, revocation, scope enforcement", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  const registered = await registerSim(ctx);
  const enrolled = await enroll(ctx, registered.installToken);
  const oldToken = enrolled.body.node.apiToken;
  const rotated = await ctx.post(
    `/api/admin/platform/nodes/${SIM}/token/rotate`,
    { scopes: ["receipts.write"], graceMs: 3600000 });
  assert.equal(rotated.status, 201);
  const newToken = rotated.body.apiToken;
  // Both keys work during overlap; new token lacks config.read.
  assert.equal((await receipt(ctx, oldToken, "heartbeat")).status, 200);
  assert.equal((await receipt(ctx, newToken, "heartbeat")).status, 200);
  const configDenied = await handleNodeConfig(new Request(
    "https://worker.test/v1/internal/node/config", {
      headers: { authorization: `Bearer ${newToken}` },
    }), ctx.env);
  assert.equal(configDenied.status, 403);
  // Revoke old token: immediate kill.
  const detail = await ctx.admin(`/api/admin/platform/nodes/${SIM}`);
  const oldTokenId = detail.body.tokens
    .find((token) => token.tokenId !== rotated.body.apiTokenId).tokenId;
  const revoked = await ctx.post(
    `/api/admin/platform/nodes/${SIM}/token/${oldTokenId}/revoke`, {});
  assert.equal(revoked.status, 200);
  assert.equal((await receipt(ctx, oldToken, "heartbeat")).status, 401);
  // Cross-node receipt naming another node is refused.
  const cross = await handleNodeReceipt(new Request(
    "https://worker.test/v1/internal/node/receipts", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${newToken}`,
      },
      body: JSON.stringify(
        { kind: "heartbeat", ok: true, nodeRef: JP }),
    }), ctx.env);
  assert.equal(cross.status, 403);
});

test("per-node protector: sync re-encrypts, stale key id fails closed", async (t) => {
  const ctx = await setup(t, { carriers: 1 });
  const registered = await registerSim(ctx);
  const enrolled = await enroll(ctx, registered.installToken);
  const node = enrolled.body.node;
  await ctx.post(`/api/admin/platform/nodes/${SIM}/backfill/run`,
    { limit: 50 });
  const sync = async (body, token) => {
    const response = await handleCredentialMaterialSync(new Request(
      "https://worker.test/v1/internal/subscription/credential-materials", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      }), ctx.env);
    return { status: response.status, body: await response.json() };
  };
  const withNodeKey = await sync(
    { channels: SIM_CHANNELS, protectorKeyId: node.protectorKeyId },
    node.apiToken);
  assert.equal(withNodeKey.status, 200, JSON.stringify(withNodeKey.body));
  assert.equal(withNodeKey.body.items.length, 3);
  const nodeProtector = createPortalTotpSecretProtector(
    { key: node.protectorKey });
  const globalProtector = createPortalTotpSecretProtector(
    { key: PROTECTOR_KEY });
  for (const item of withNodeKey.body.items) {
    const plain = nodeProtector.unprotect(item.protected);
    assert.ok(JSON.parse(plain).uuid);
    assert.equal(globalProtector.unprotect(item.protected), null);
  }
  const stale = await sync(
    { channels: SIM_CHANNELS, protectorKeyId: "nprot_stale" },
    node.apiToken);
  assert.equal(stale.status, 409);
  // Legacy global token path unchanged (JP transition).
  const legacy = await sync({ channels: SIM_CHANNELS },
    "synthetic-global-token-0001");
  assert.equal(legacy.status, 200);
  assert.ok(JSON.parse(
    globalProtector.unprotect(legacy.body.items[0].protected)).uuid);
});

test("degraded evaluator: stale heartbeat removes + alerts, recovery resolves", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  const registered = await registerSim(ctx);
  const enrolled = await enroll(ctx, registered.installToken);
  const token = enrolled.body.node.apiToken;
  for (const kind of ["listener", "sync", "metering"]) {
    await receipt(ctx, token, kind);
  }
  await ctx.db.prepare(
    "UPDATE platform_node_skeleton SET heartbeat_at = ? WHERE node_ref = ?",
  ).bind(iso(NOW - 20 * 60000), SIM).run();
  const { createEpochFencedD1Global } = await import(
    "../src/epoch-fenced-d1.mjs");
  const result = await evaluateDegradedNodes({
    db: createEpochFencedD1Global(ctx.db, 21), now: NOW,
  });
  assert.deepEqual(result.degraded, [SIM]);
  const alert = await ctx.db.prepare(
    `SELECT kind, state FROM platform_ops_alerts
      WHERE alert_key = ?`,
  ).bind(`node_degraded:${SIM}`).first();
  assert.deepEqual([alert.kind, alert.state], ["node_degraded", "firing"]);
  const d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  assert.equal(d1.channels.filter((c) => c.ready).length, 0);
  // Fresh receipts recover to ready and resolve the alert. Receipt
  // handler uses wall-clock now; restamp heartbeat via receipts.
  for (const kind of ["listener", "sync", "metering"]) {
    await receipt(ctx, token, kind);
  }
  const row = await ctx.db.prepare(
    "SELECT state FROM platform_node_skeleton WHERE node_ref = ?",
  ).bind(SIM).first();
  assert.equal(row.state, "ready");
  const resolved = await ctx.db.prepare(
    "SELECT state FROM platform_ops_alerts WHERE alert_key = ?",
  ).bind(`node_degraded:${SIM}`).first();
  assert.equal(resolved.state, "resolved");
});

test("alias retire guard + autoIssuance/channel conflicts", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  const alias = await ctx.post("/api/admin/platform/nodes", {
    nodeRef: "node-bwh-alias", displayName: "BWH alias",
    providerRef: "provider-bwh", regionRef: "region-us",
    aliasUntil: "2027-03-17T00:00:00.000Z",
    channels: channelsInput([
      "channel-alias-vless", "channel-alias-hy2", "channel-alias-tuic",
    ]),
  });
  assert.equal(alias.status, 201, JSON.stringify(alias.body));
  const retire = await ctx.post(
    "/api/admin/platform/nodes/node-bwh-alias/retire", {});
  assert.equal(retire.status, 409);
  assert.equal(retire.body.error, "node_alias_protected");
  // Channel already claimed by another node cannot be re-registered.
  const hijack = await ctx.post("/api/admin/platform/nodes", {
    nodeRef: "node-hijack", displayName: "Hijack",
    providerRef: "provider-x", regionRef: "region-x",
    channels: channelsInput([
      "channel-alias-vless", "channel-hijack-hy2", "channel-hijack-tuic",
    ]),
  });
  assert.equal(hijack.status, 409);
  // Second autoIssuance node refused.
  const first = await ctx.post("/api/admin/platform/nodes", {
    nodeRef: "node-default", displayName: "Default",
    providerRef: "provider-x", regionRef: "region-x",
    autoIssuance: true,
    channels: channelsInput([
      "channel-default-vless", "channel-default-hy2",
      "channel-default-tuic",
    ]),
  });
  assert.equal(first.status, 201);
  const second = await ctx.post("/api/admin/platform/nodes", {
    nodeRef: "node-default-2", displayName: "Default 2",
    providerRef: "provider-x", regionRef: "region-x",
    autoIssuance: true,
    channels: channelsInput([
      "channel-default2-vless", "channel-default2-hy2",
      "channel-default2-tuic",
    ]),
  });
  assert.equal(second.status, 409);
  assert.equal(second.body.error, "node_auto_issuance_conflict");
});

test("admin gating: capability + fresh MFA; health projection", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  await registerSim(ctx);
  // Plain admin without node capability: nothing, not even list.
  await ctx.db.prepare(
    "UPDATE platform_accounts SET metadata_json = '{}' WHERE id = 'acct'",
  ).run();
  assert.equal((await ctx.admin("/api/admin/platform/nodes")).status, 403);
  assert.equal((await ctx.post("/api/admin/platform/nodes", {})).status, 403);
  // Read-only grant: list ok, write refused.
  await ctx.db.prepare(
    "UPDATE platform_accounts SET metadata_json = ? WHERE id = 'acct'",
  ).bind(JSON.stringify({ node_capabilities: ["node.read"] })).run();
  const list = await ctx.admin("/api/admin/platform/nodes");
  assert.equal(list.status, 200);
  assert.equal(list.body.nodes.length, 1);
  assert.equal(list.body.nodes[0].state, "pending");
  assert.equal(list.body.secret.limitBytes, 5100);
  assert.equal((await ctx.post(
    `/api/admin/platform/nodes/${SIM}/disable`, {})).status, 403);
  // Write grant but stale MFA: refused.
  await ctx.db.prepare(
    "UPDATE platform_accounts SET metadata_json = ? WHERE id = 'acct'",
  ).bind(JSON.stringify({ node_role: "super_admin" })).run();
  const staleActor = {
    ...ctx.actor, authTime: Math.floor(NOW / 1000) - 3600,
  };
  const stale = await ctx.post(`/api/admin/platform/nodes/${SIM}/disable`,
    {}, { now: NOW, sessionValidator: async () => ({ actor: staleActor }) });
  assert.equal(stale.status, 403);
  assert.equal(stale.body.error, "admin_fresh_mfa_required");
  // Version target + behind marker in health.
  const target = await ctx.admin(
    "/api/admin/platform/node-version-targets/agent", {
      method: "PUT", body: JSON.stringify({ latestVersion: "2.0.0" }),
    });
  assert.equal(target.status, 200);
  const health = await listNodesHealth(
    { db: ctx.db, env: ctx.env, now: NOW });
  assert.equal(health.nodes[0].versions.agent.latest, "2.0.0");
});

test("relay whitelist: node admin + agent kinds, headers stripped", () => {
  const cases = [
    ["/api/write/v1/admin/platform/nodes", "node_admin_write", "POST",
      "/api/admin/platform/nodes"],
    ["/api/write/v1/admin/platform/nodes/node-sim-01/disable",
      "node_admin_write", "POST",
      "/api/admin/platform/nodes/node-sim-01/disable"],
    ["/api/write/v1/admin/platform/nodes/node-sim-01/token/napi_1/revoke",
      "node_admin_write", "POST",
      "/api/admin/platform/nodes/node-sim-01/token/napi_1/revoke"],
    ["/api/write/v1/admin/platform/node-version-targets/agent",
      "node_admin_write", "PUT",
      "/api/admin/platform/node-version-targets/agent"],
    ["/api/read/v1/admin/platform/nodes", "node_admin_read", "GET",
      "/api/admin/platform/nodes"],
    ["/api/read/v1/admin/platform/nodes/node-sim-01",
      "node_admin_read", "GET", "/api/admin/platform/nodes/node-sim-01"],
    ["/api/write/v1/internal/node/enroll", "node_write", "POST",
      "/v1/internal/node/enroll"],
    ["/api/write/v1/internal/node/receipts", "node_write", "POST",
      "/v1/internal/node/receipts"],
    ["/api/write/v1/internal/node/backfill/run", "node_write", "POST",
      "/v1/internal/node/backfill/run"],
    ["/api/read/v1/internal/node/config", "node_read", "GET",
      "/v1/internal/node/config"],
  ];
  for (const [path, kind, method, workerPath] of cases) {
    const route = resolveRelayMoneyRoute(path, "");
    assert.deepEqual([route?.kind, route?.method, route?.workerPath],
      [kind, method, workerPath], path);
  }
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/internal/node/enroll", "?x=1"), null);
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/admin/platform/nodes/node-sim-01/explode", ""), null);
  const headers = relayForwardHeaders("node_write", {
    authorization: "Bearer napi_x", cookie: "secret",
    "x-flylink-ingress-key": "ingress",
  });
  assert.deepEqual(headers, {
    "content-type": "application/json", authorization: "Bearer napi_x",
  });
});

test("agent helpers: config, listener parse, marker, enroll flow", async () => {
  const config = resolveSkeletonAgentConfig({
    PLATFORM_METERING_WORKER_ORIGIN: "https://relay.example.com/api/write",
    PLATFORM_METERING_WORKER_INGRESS_KEY: "ingress",
    NODE_INSTALL_TOKEN: "ninst_test",
  });
  assert.equal(config.origin, "https://relay.example.com");
  const ports = parseListeningPorts(
    "LISTEN 0 4096 0.0.0.0:8443 0.0.0.0:*\n"
    + "UNCONN 0 0 [::]:8444 [::]:*\n");
  assert.deepEqual([...ports].sort(), [8443, 8444]);
  const listener = listenerReceipt([
    { protocol: "vless", serverConfig: { port: 8443 } },
    { protocol: "hysteria2", serverConfig: { port: 9999 } },
  ], ports);
  assert.equal(listener.ok, false);
  assert.equal(markerFresh("/nope", NOW, 1000, {
    existsSync: () => true, statSync: () => ({ mtimeMs: NOW - 500 }),
  }), true);
  // Enroll writes credentials to env file only.
  const writes = [];
  const result = await runSkeletonAgentOnce(config, {
    fetchFn: async () => new Response(JSON.stringify({
      node: {
        nodeRef: SIM, apiToken: "napi_test", protectorKey: "k".repeat(64),
        protectorKeyId: "nprot_1", channels: SIM_CHANNELS,
      },
    }), { status: 201 }),
    writeFileSync: (path, text, opts) => writes.push([path, text, opts]),
    chmodSync: () => {},
  });
  assert.equal(result.enrolled, true);
  assert.equal(writes.length, 1);
  assert.match(writes[0][1], /NODE_API_TOKEN=napi_test/);
  assert.equal(writes[0][2].mode, 0o600);
});
