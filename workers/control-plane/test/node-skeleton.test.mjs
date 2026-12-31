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
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  compareVersions, versionBehind, secretSizeGate, slimProxyConfig,
  mergeOwnedServers, estimateQuotaBurn, receiptsComplete,
  effectiveNodeState, d1OwnedChannels, evaluateDegradedNodes,
  listNodesHealth, undecryptableShouldFail, renderEquivalence,
  transitionNodeState, recordNodeReceipt, revokeApiToken,
  runBackfillChunk, createBackfillJob, enrollNode,
} from "../src/node-skeleton.mjs";
import { handleSubscriptionArtifact }
  from "../src/subscription-runtime-routes.mjs";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";
import { resolveEntitledNodeProjection }
  from "../src/desktop-grant-node-projection.mjs";
import { handleAdminDistribution }
  from "../src/admin-distribution-routes.mjs";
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
import {
  resolveCredentialSyncToken, runCredentialSync,
} from "../../../agent/credential-material-sync.mjs";
import {
  resolveMeteringToken, runNodeMeteringOnce,
} from "../../../agent/node-metering-agent.mjs";
import { assertSecretSizeGate }
  from "../../../ops/jp-node/build-subscription-secret-package.mjs";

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
    "0039_node_skeleton_phase1.sql",
    "0040_ops_alerts_phase1.sql"]) {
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

async function adoptLegacy(ctx, nodeRef, channelRefs, {
  metadata = {}, aliasUntil = null,
} = {}) {
  await ctx.db.prepare(
    `INSERT INTO platform_edge_registered_nodes
       (node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
        image_manifest_ref, release_ref, lifecycle, status,
        first_boot_packet_ref, registered_at, updated_at, metadata_json)
     VALUES (?, 'provider-sim', 'region-sim', 'data-plane', ?,
             'manual', 'manual', 'registered', 'active', 'manual', ?, ?, ?)`,
  ).bind(nodeRef, JSON.stringify(channelRefs), iso(NOW), iso(NOW),
    JSON.stringify({ displayName: nodeRef, autoIssuance: false,
      ...metadata })).run();
  const adopted = await ctx.post(
    `/api/admin/platform/nodes/${nodeRef}/adopt`, {
      displayName: nodeRef, countryCode: "JP",
      ...(aliasUntil ? { aliasUntil } : {}),
      channels: channelsInput(channelRefs),
    });
  assert.equal(adopted.status, 201, JSON.stringify(adopted.body));
  return adopted.body;
}

// DB wrapper that runs `mutate` (against the real db) just before
// the first batch lands: simulates a concurrent writer winning the
// race between this call's read and its batch.
function racingDb(db, mutate) {
  let fired = false;
  const wrap = (statement) => ({
    bind: (...args) => {
      const bound = statement.bind(...args);
      return {
        _raw: bound,
        first: () => bound.first(),
        all: () => bound.all(),
        run: () => bound.run(),
      };
    },
    first: () => statement.first(),
    all: () => statement.all(),
    run: () => statement.run(),
  });
  return {
    prepare: (sql) => wrap(db.prepare(sql)),
    batch: async (statements) => {
      if (!fired) {
        fired = true;
        await mutate();
      }
      return db.batch(statements.map((st) => st._raw ?? st));
    },
  };
}

async function auditCount(ctx, nodeRef, action) {
  const row = await ctx.db.prepare(
    `SELECT COUNT(*) AS n FROM platform_node_audit_log
      WHERE node_ref = ? AND action = ?`,
  ).bind(nodeRef, action).first();
  return row.n;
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
  // Backfill gate: latest job done before receipts can promote.
  await ctx.post(`/api/admin/platform/nodes/${SIM}/backfill/run`,
    { limit: 50 });
  for (const kind of ["listener", "sync", "metering"]) {
    await receipt(ctx, token, kind);
  }
  // Receipt retention: an ancient receipt is pruned by the tick.
  await ctx.db.prepare(
    `INSERT INTO platform_node_receipts
       (id, node_ref, kind, ok, detail_json, reported_at, created_at)
     VALUES ('nrcpt_ancient', ?, 'heartbeat', 1, '{}', ?, ?)`,
  ).bind(SIM, iso(NOW - 100 * 86400000), iso(NOW - 100 * 86400000)).run();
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
  assert.equal(await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM platform_node_receipts WHERE id = 'nrcpt_ancient'",
  ).first().then((r) => r.n), 0);
  assert.ok(await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM platform_node_receipts WHERE node_ref = ?",
  ).bind(SIM).first().then((r) => r.n) > 0);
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
  // Alias disable semantics: disable is a distribution stop, so it
  // is refused on the same terms until 2027-03-17 (old gift cards).
  const disable = await ctx.post(
    "/api/admin/platform/nodes/node-bwh-alias/disable", {});
  assert.equal(disable.status, 409);
  assert.equal(disable.body.error, "node_alias_protected");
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
  assert.equal(await auditCount(ctx, "system",
    "node.version_target_set"), 1);
});


test("stock metering projection: heartbeat evidence only, ops read-only", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  await registerSim(ctx);
  const fresh = iso(NOW - 60_000);
  const fresher = iso(NOW - 30_000);
  const heartbeat = (nodeRef, key, seen, success, version) => ctx.db.prepare(
    `INSERT INTO platform_node_collector_heartbeats
       (node_ref, collector_key, last_seen_at, last_success_at,
        last_error_code, agent_version, boot_id, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, 'boot-1', ?)`,
  ).bind(nodeRef, key, seen, success, version, seen);
  const cycleStart = new Date(Date.UTC(
    new Date(NOW).getUTCFullYear(), new Date(NOW).getUTCMonth(), 1));
  await ctx.db.batch([
    // JP stock node: never adopted, three of four collectors fresh
    // (tuic never reported), agent version from the newest row.
    heartbeat(JP, "user:vless", fresher, fresher, "agent-2.1.0"),
    heartbeat(JP, "user:hy2", fresh, fresh, "agent-2.0.0"),
    heartbeat(JP, "nic", fresh, fresh, "agent-2.0.0"),
    // Skeleton node also heartbeats: must not duplicate as stock.
    heartbeat(SIM, "nic", fresh, fresh, "agent-9.9.9"),
    // Stock node with heartbeat but no NIC samples: not_collected.
    heartbeat("node-stock-nicless", "nic", fresh, fresh, "agent-1.0.0"),
    // Stale stock heartbeat: degraded, still evidence-based.
    heartbeat("node-stock-stale", "nic",
      iso(NOW - 20 * 60_000), iso(NOW - 20 * 60_000), "agent-0.9.0"),
    // BWH ghost guard: quota + cursor rows but NO heartbeat row.
    ctx.db.prepare(
      `INSERT INTO platform_node_traffic_quotas
         (node_ref, provider_ref, quota_bytes, counting_mode,
          cycle_anchor_at, cycle_months, interface_name, warn_pct_1,
          warn_pct_2, enabled, stall_enabled, updated_at, updated_by)
       VALUES ('node-bwh-us-a', 'provider-bwh', 10000, 'tx', ?, 1,
               'eth0', 80, 90, 0, 0, ?, 'test')`,
    ).bind(cycleStart.toISOString(), fresh),
    ctx.db.prepare(
      `INSERT INTO platform_node_traffic_cursors
         (node_ref, counter_kind, counter_key, rx_bytes, tx_bytes,
          boot_id, epoch, observed_at, updated_at)
       VALUES ('node-bwh-us-a', 'nic', 'eth0', 100, 100,
               'boot-bwh', 0, ?, ?)`,
    ).bind(fresh, fresh),
    // JP quota: tx counting (egress caliber), eth0 only.
    ctx.db.prepare(
      `INSERT INTO platform_node_traffic_quotas
         (node_ref, provider_ref, quota_bytes, counting_mode,
          cycle_anchor_at, cycle_months, interface_name, warn_pct_1,
          warn_pct_2, enabled, stall_enabled, updated_at, updated_by)
       VALUES (?, 'provider-vultr', 10000, 'tx', ?, 1,
               'eth0', 80, 90, 1, 1, ?, 'test')`,
    ).bind(JP, cycleStart.toISOString(), fresh),
    ctx.db.prepare(
      `INSERT INTO platform_node_traffic_samples
         (id, sample_digest, node_ref, counter_kind, counter_key,
          channel_ref, peer_node_ref, traffic_class,
          interval_started_at, interval_ended_at, observed_at,
          rx_delta_bytes, tx_delta_bytes, source_ref, created_at)
       VALUES ('sample-jp-1', 'digest-jp-1', ?, 'nic', 'eth0',
               NULL, NULL, 'nic', ?, ?, ?, 900, 400, 'test', ?)`,
    ).bind(JP, fresh, fresher, fresher, fresher),
    // A different interface must not pollute the eth0 sum.
    ctx.db.prepare(
      `INSERT INTO platform_node_traffic_samples
         (id, sample_digest, node_ref, counter_kind, counter_key,
          channel_ref, peer_node_ref, traffic_class,
          interval_started_at, interval_ended_at, observed_at,
          rx_delta_bytes, tx_delta_bytes, source_ref, created_at)
       VALUES ('sample-jp-2', 'digest-jp-2', ?, 'nic', 'lo',
               NULL, NULL, 'nic', ?, ?, ?, 7000, 7000, 'test', ?)`,
    ).bind(JP, fresh, fresher, fresher, fresher),
  ]);

  // ops_role=super_admin (alert-center grant) reads, never writes.
  await ctx.db.prepare(
    "UPDATE platform_accounts SET metadata_json = ? WHERE id = 'acct'",
  ).bind(JSON.stringify({ ops_role: "super_admin" })).run();
  const list = await ctx.admin("/api/admin/platform/nodes");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const refs = list.body.nodes.map((node) => node.nodeRef);
  assert.ok(refs.includes(JP), refs.join(","));
  assert.ok(!refs.includes("node-bwh-us-a"), "BWH ghost row");
  assert.equal(refs.filter((ref) => ref === SIM).length, 1);
  // Third-party nodes have no collector heartbeat: no fabricated
  // row appears for them (exact ref set pins this).
  assert.deepEqual([...refs].sort(), [
    JP, SIM, "node-stock-nicless", "node-stock-stale",
  ].sort());
  const jp = list.body.nodes.find((node) => node.nodeRef === JP);
  assert.equal(jp.source, "stock_metering");
  assert.equal(jp.skeletonRegistered, false);
  assert.equal(jp.state, "syncing");
  assert.equal(jp.renderAuthoritative, false);
  assert.equal(jp.heartbeatAt, fresher);
  assert.equal(jp.receipts.syncAt, fresher);
  assert.equal(jp.receipts.meteringAt, fresher);
  assert.equal(jp.versions.agent.current, "agent-2.1.0");
  assert.deepEqual(jp.channels.map((c) => c.channelRef), [
    "channel-vultr-jp-01-hy2",
    "channel-vultr-jp-01-tuic",
    "channel-vultr-jp-01-vless-reality-tcp",
  ]);
  assert.deepEqual(jp.channels.map((c) => c.protocol),
    ["hysteria2", "tuic", "vless"]);
  const tuic = jp.heartbeatCollectors
    .find((c) => c.collectorKey === "user:tuic");
  assert.equal(tuic.state, "never_reported");
  assert.equal(tuic.lastSuccessAt, null);
  // tx egress caliber is explicit; rx 900 never enters usedBytes.
  assert.equal(jp.usage.state, "measured");
  assert.equal(jp.usage.countingMode, "tx");
  assert.equal(jp.usage.usedBytes, "400");
  assert.equal(jp.usage.quotaBytes, "10000");
  assert.equal(jp.usage.percentUsed, 4);
  const nicless = list.body.nodes
    .find((node) => node.nodeRef === "node-stock-nicless");
  assert.equal(nicless.usage.state, "not_collected");
  assert.equal(nicless.usage.usedBytes, null);
  assert.equal(nicless.usage.countingMode, "tx");
  assert.deepEqual(nicless.channels, []);
  const stale = list.body.nodes
    .find((node) => node.nodeRef === "node-stock-stale");
  assert.equal(stale.state, "degraded");
  const sim = list.body.nodes.find((node) => node.nodeRef === SIM);
  assert.equal(sim.source, "skeleton");
  assert.equal(sim.skeletonRegistered, true);

  // Stock detail: read-only, no tokens/audit fabricated.
  const detail = await ctx.admin(`/api/admin/platform/nodes/${JP}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.node.source, "stock_metering");
  assert.deepEqual(detail.body.tokens, []);
  assert.deepEqual(detail.body.audit, []);
  assert.ok(detail.body.receipts.some(
    (r) => r.kind === "user:vless" && r.ok === true));
  // A ref with no heartbeat evidence stays not found.
  assert.equal((await ctx.admin(
    "/api/admin/platform/nodes/node-bwh-us-a")).status, 404);
  // node-traffic read rides the same ops.read gate.
  const traffic = await ctx.admin("/api/admin/platform/node-traffic");
  assert.equal(traffic.status, 200, JSON.stringify(traffic.body));
  assert.equal(traffic.body.schemaVersion, "admin-node-traffic/v1");
  // ops grants never write, even with fresh MFA.
  assert.equal((await ctx.post(
    `/api/admin/platform/nodes/${JP}/disable`, {})).status, 403);
  assert.equal((await ctx.post("/api/admin/platform/nodes", {})).status, 403);

  // Explicit ops.read grant also reads; plain admin gets nothing.
  await ctx.db.prepare(
    "UPDATE platform_accounts SET metadata_json = ? WHERE id = 'acct'",
  ).bind(JSON.stringify({ ops_capabilities: ["ops.read"] })).run();
  assert.equal((await ctx.admin("/api/admin/platform/nodes")).status, 200);
  await ctx.db.prepare(
    "UPDATE platform_accounts SET metadata_json = '{}' WHERE id = 'acct'",
  ).run();
  assert.equal((await ctx.admin("/api/admin/platform/nodes")).status, 403);
  assert.equal((await ctx.admin(
    "/api/admin/platform/node-traffic")).status, 403);
  assert.equal((await ctx.admin(
    `/api/admin/platform/nodes/${JP}`)).status, 403);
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
    ["/api/read/v1/admin/platform/nodes/render-equivalence",
      "node_admin_read", "GET",
      "/api/admin/platform/nodes/render-equivalence"],
    ["/api/read/v1/admin/platform/node-traffic",
      "node_admin_read", "GET", "/api/admin/platform/node-traffic"],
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
  // Node-traffic is GET-only at the relay: no write counterpart,
  // no query, and the frontend /api/admin/* path never resolves
  // here (the Admin BFF translates onto /api/read/v1/*).
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/admin/platform/node-traffic", ""), null);
  assert.equal(resolveRelayMoneyRoute(
    "/api/read/v1/admin/platform/node-traffic", "?x=1"), null);
  assert.equal(resolveRelayMoneyRoute(
    "/api/admin/platform/node-traffic", ""), null);
  assert.equal(resolveRelayMoneyRoute(
    "/api/admin/platform/nodes", ""), null);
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
  // Enroll env default must match the path the sync/metering
  // systemd units load (/etc/flylink-node/node-skeleton.env).
  assert.equal(config.envFile, "/etc/flylink-node/node-skeleton.env");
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
  assert.equal(writes[0][0], "/etc/flylink-node/node-skeleton.env");
  assert.match(writes[0][1], /NODE_API_TOKEN=napi_test/);
  assert.equal(writes[0][2].mode, 0o600);
});

test("pure: disabled/retired adopted drops secret; undecryptable grading", () => {
  const secret = [{ name: "jp" }, { name: "other" }];
  const entry = (over) => ({
    channelRef: "jp", server: { name: "jp", d1: true },
    ready: false, authoritative: false, state: "syncing", ...over,
  });
  // Adopted, never ready: pending/syncing/degraded keep the secret
  // fallback (JP protection); disabled/retired remove it outright.
  for (const state of ["pending", "syncing", "degraded"]) {
    assert.deepEqual(mergeOwnedServers(secret, [entry({ state })]), secret);
  }
  for (const state of ["disabled", "retired"]) {
    assert.deepEqual(mergeOwnedServers(secret, [entry({ state })]),
      [{ name: "other" }]);
  }
  // Undecryptable (server null): secret fate still follows state.
  assert.deepEqual(
    mergeOwnedServers(secret, [entry({ server: null })]), secret);
  assert.deepEqual(mergeOwnedServers(secret,
    [entry({ server: null, state: "disabled" })]), [{ name: "other" }]);
  assert.deepEqual(mergeOwnedServers(secret,
    [entry({ server: null, authoritative: true, state: "degraded" })]),
  [{ name: "other" }]);
  // Whole-render 503 only for should-render channels.
  const bad = (over) => ({
    channelRef: "jp", nodeRef: JP, state: "ready", ready: true,
    authoritative: true, ...over,
  });
  assert.equal(undecryptableShouldFail([bad({})], secret).length, 1);
  assert.equal(undecryptableShouldFail(
    [bad({ authoritative: false })], secret).length, 0);
  assert.equal(undecryptableShouldFail(
    [bad({ authoritative: false })], [{ name: "other" }]).length, 1);
  assert.equal(undecryptableShouldFail(
    [bad({ ready: false, state: "syncing", authoritative: false })],
    secret).length, 0);
  assert.equal(undecryptableShouldFail(
    [bad({ ready: false, state: "degraded" })], secret).length, 0);
  assert.equal(undecryptableShouldFail(
    [bad({ ready: false, state: "disabled" })], secret).length, 0);
  // Secret packaging gate intercepts oversize.
  assert.throws(() => assertSecretSizeGate("x".repeat(5101)),
    /over the 5100-byte/);
  assert.equal(assertSecretSizeGate("x".repeat(5100)).ok, true);
});

test("adopt not ready: disable and retire remove secret entries", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  const secretServers = channelsInput(JP_CHANNELS)
    .map((channel) => channel.serverConfig);
  await adoptLegacy(ctx, JP, JP_CHANNELS);
  let d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  assert.deepEqual(mergeOwnedServers(secretServers, d1.channels),
    secretServers);
  // Disable before first ready: unconditional removal.
  const disabled = await ctx.post(
    `/api/admin/platform/nodes/${JP}/disable`, {});
  assert.equal(disabled.body.state, "disabled");
  d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  assert.deepEqual(mergeOwnedServers(secretServers, d1.channels), []);
  // A second adopted node retired before ready: same removal.
  const otherChannels = [
    "channel-legacy2-vless", "channel-legacy2-hy2",
    "channel-legacy2-tuic",
  ];
  const otherSecret = channelsInput(otherChannels)
    .map((channel) => channel.serverConfig);
  await adoptLegacy(ctx, "node-legacy2", otherChannels);
  const retired = await ctx.post(
    "/api/admin/platform/nodes/node-legacy2/retire", {});
  assert.equal(retired.body.state, "retired");
  d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  const merged = mergeOwnedServers(
    [...secretServers, ...otherSecret], d1.channels);
  assert.deepEqual(merged, []);
});

test("undecryptable channel: grading against D1 state", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  const secretServers = channelsInput(JP_CHANNELS)
    .map((channel) => channel.serverConfig);
  const adopted = await adoptLegacy(ctx, JP, JP_CHANNELS);
  await ctx.db.prepare(
    `UPDATE platform_node_channels SET protected_server_config = 'garbage'
      WHERE channel_ref = ?`,
  ).bind(JP_CHANNELS[0]).run();
  // Syncing + not authoritative: secret entry kept, no whole fail.
  let d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  assert.equal(d1.undecryptable.length, 1);
  assert.equal(
    undecryptableShouldFail(d1.undecryptable, secretServers).length, 0);
  assert.deepEqual(mergeOwnedServers(secretServers, d1.channels),
    secretServers);
  // Ready + authoritative with a corrupt blob: should-render, so
  // the whole render must fail instead of silently shrinking.
  const enrolled = await enroll(ctx, adopted.installToken);
  for (const kind of ["listener", "sync", "metering"]) {
    await receipt(ctx, enrolled.body.node.apiToken, kind);
  }
  // Wall-clock now: receipts are stamped in real time, which is
  // minutes after the fixture NOW by the time this test runs.
  d1 = await d1OwnedChannels(
    { db: ctx.db, env: ctx.env, now: Date.now() });
  assert.deepEqual(
    undecryptableShouldFail(d1.undecryptable, secretServers)
      .map((entry) => entry.channelRef),
    [JP_CHANNELS[0]]);
  assert.deepEqual(
    mergeOwnedServers(secretServers, d1.channels)
      .map((server) => server.name),
    JP_CHANNELS.slice(1));
  // Disabled: no whole-render fail, channel simply gone.
  await ctx.post(`/api/admin/platform/nodes/${JP}/disable`, {});
  d1 = await d1OwnedChannels({ db: ctx.db, env: ctx.env, now: NOW });
  assert.equal(
    undecryptableShouldFail(d1.undecryptable, secretServers).length, 0);
  assert.deepEqual(mergeOwnedServers(secretServers, d1.channels), []);
});

test("promote gate: latest backfill job must be done; autoIssuance ready gate", async (t) => {
  const ctx = await setup(t, { carriers: 2 });
  const registered = await ctx.post("/api/admin/platform/nodes", {
    nodeRef: SIM, displayName: "Sim Node", providerRef: "provider-sim",
    regionRef: "region-sim", countryCode: "JP", autoIssuance: true,
    channels: channelsInput(SIM_CHANNELS),
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  // Pending autoIssuance node is NOT the registry default yet.
  const registryAuto = async () => {
    const row = await ctx.db.prepare(
      `SELECT json_extract(metadata_json, '$.autoIssuance') AS auto
         FROM platform_edge_registered_nodes WHERE node_ref = ?`,
    ).bind(SIM).first();
    return row.auto;
  };
  assert.equal(await registryAuto(), 0);
  const enrolled = await enroll(ctx, registered.body.installToken);
  const token = enrolled.body.node.apiToken;
  // Receipts complete but backfill pending: no promotion.
  let last;
  for (const kind of ["listener", "sync", "metering"]) {
    last = await receipt(ctx, token, kind);
  }
  assert.equal(last.body.receipt.state, "syncing");
  assert.equal(last.body.receipt.receiptsComplete, true);
  assert.equal(last.body.receipt.backfillGateOpen, false);
  assert.equal(await registryAuto(), 0);
  // Backfill done, next receipt promotes and flips autoIssuance.
  await ctx.post(`/api/admin/platform/nodes/${SIM}/backfill/run`,
    { limit: 50 });
  last = await receipt(ctx, token, "heartbeat");
  assert.equal(last.body.receipt.state, "ready");
  assert.equal(last.body.receipt.backfillGateOpen, true);
  assert.equal(await registryAuto(), 1);
  // Disable clears the registry flag again.
  await ctx.post(`/api/admin/platform/nodes/${SIM}/disable`, {});
  assert.equal(await registryAuto(), 0);
});

test("races: transition/receipt/revoke/degraded CAS, no false audit", async (t) => {
  const ctx = await setup(t, { carriers: 0 });
  const registered = await registerSim(ctx);
  const enrolled = await enroll(ctx, registered.installToken);
  const token = enrolled.body.node.apiToken;
  await ctx.post(`/api/admin/platform/nodes/${SIM}/backfill/run`,
    { limit: 50 });
  for (const kind of ["listener", "sync", "metering"]) {
    await receipt(ctx, token, kind);
  }
  // Degraded evaluator loses to a fresh heartbeat: no flip, no
  // alert, no audit.
  await ctx.db.prepare(
    "UPDATE platform_node_skeleton SET heartbeat_at = ? WHERE node_ref = ?",
  ).bind(iso(NOW - 20 * 60000), SIM).run();
  const degradedRace = await evaluateDegradedNodes({
    db: racingDb(ctx.db, async () => {
      await ctx.db.prepare(
        "UPDATE platform_node_skeleton SET heartbeat_at = ? WHERE node_ref = ?",
      ).bind(iso(Date.now()), SIM).run();
    }),
    now: Date.now(),
  });
  assert.deepEqual(degradedRace.degraded, []);
  assert.equal(await auditCount(ctx, SIM, "node.degraded"), 0);
  assert.equal((await ctx.db.prepare(
    "SELECT state FROM platform_node_skeleton WHERE node_ref = ?",
  ).bind(SIM).first()).state, "ready");
  // Transition loses to a concurrent disable: conflict, no audit,
  // registry not flipped by the loser.
  await assert.rejects(
    transitionNodeState({
      db: racingDb(ctx.db, async () => {
        await ctx.db.batch([
          ctx.db.prepare(
            "UPDATE platform_node_skeleton SET state = 'disabled' WHERE node_ref = ?",
          ).bind(SIM),
          ctx.db.prepare(
            "UPDATE platform_edge_registered_nodes SET status = 'disabled' WHERE node_ref = ?",
          ).bind(SIM),
        ]);
      }),
      actorRef: "admin-race", nodeRef: SIM, action: "disable", now: NOW,
    }),
    (error) => error.code === "node_state_conflict");
  assert.equal(await auditCount(ctx, SIM, "node.disabled"), 0);
  // Enable must not resurrect a concurrently retired node.
  await assert.rejects(
    transitionNodeState({
      db: racingDb(ctx.db, async () => {
        await ctx.db.batch([
          ctx.db.prepare(
            "UPDATE platform_node_skeleton SET state = 'retired' WHERE node_ref = ?",
          ).bind(SIM),
          ctx.db.prepare(
            "UPDATE platform_edge_registered_nodes SET status = 'retired' WHERE node_ref = ?",
          ).bind(SIM),
        ]);
      }),
      actorRef: "admin-race", nodeRef: SIM, action: "enable", now: NOW,
    }),
    (error) => error.code === "node_state_conflict");
  assert.equal((await ctx.db.prepare(
    "SELECT state FROM platform_node_skeleton WHERE node_ref = ?",
  ).bind(SIM).first()).state, "retired");
  assert.equal(await auditCount(ctx, SIM, "node.enabled"), 0);
  // Receipt racing a disable records nothing.
  const ctx2 = await setup(t, { carriers: 0 });
  const reg2 = await registerSim(ctx2);
  const enr2 = await enroll(ctx2, reg2.installToken);
  await assert.rejects(
    recordNodeReceipt({
      db: racingDb(ctx2.db, async () => {
        await ctx2.db.prepare(
          "UPDATE platform_node_skeleton SET state = 'disabled' WHERE node_ref = ?",
        ).bind(SIM).run();
      }),
      nodeRef: SIM, kind: "heartbeat", ok: true, now: Date.now(),
    }),
    (error) => error.code === "node_not_accepting_receipts");
  assert.equal((await ctx2.db.prepare(
    "SELECT COUNT(*) AS n FROM platform_node_receipts WHERE node_ref = ?",
  ).bind(SIM).first()).n, 0);
  assert.equal((await ctx2.db.prepare(
    "SELECT state FROM platform_node_skeleton WHERE node_ref = ?",
  ).bind(SIM).first()).state, "disabled");
  // Revoke racing a revoke: second fails, exactly zero false audit.
  const detail = await ctx2.admin(`/api/admin/platform/nodes/${SIM}`);
  const tokenId = detail.body.tokens[0].tokenId;
  void enr2;
  await assert.rejects(
    revokeApiToken({
      db: racingDb(ctx2.db, async () => {
        await ctx2.db.prepare(
          "UPDATE platform_node_api_tokens SET revoked_at = ? WHERE id = ?",
        ).bind(iso(Date.now()), tokenId).run();
      }),
      actorRef: "admin-race", nodeRef: SIM, tokenId, now: Date.now(),
    }),
    (error) => error.code === "node_token_not_found");
  assert.equal(await auditCount(ctx2, SIM, "node.token_revoked"), 0);
});

test("enroll: verify-before-consume, disabled refuse, re-enroll overlap", async (t) => {
  const ctx = await setup(t, { carriers: 1 });
  const registered = await registerSim(ctx);
  // Master protector missing: refuse without burning the token.
  await assert.rejects(
    enrollNode({
      db: ctx.db, env: { CONTROL_DB: ctx.db },
      installToken: registered.installToken, now: Date.now(),
    }),
    (error) => error.code === "node_protector_unavailable");
  let stored = await ctx.db.prepare(
    "SELECT consumed_at FROM platform_node_install_tokens",
  ).first();
  assert.equal(stored.consumed_at, null);
  // Disabled node: refuse without burning; enable, same token works.
  await ctx.post(`/api/admin/platform/nodes/${SIM}/disable`, {});
  const refused = await enroll(ctx, registered.installToken);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "node_disabled");
  stored = await ctx.db.prepare(
    "SELECT consumed_at FROM platform_node_install_tokens",
  ).first();
  assert.equal(stored.consumed_at, null);
  await ctx.post(`/api/admin/platform/nodes/${SIM}/enable`, {});
  const enrolled = await enroll(ctx, registered.installToken);
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  const first = enrolled.body.node;
  await ctx.post(`/api/admin/platform/nodes/${SIM}/backfill/run`,
    { limit: 50 });
  // Re-enroll: old API token enters overlap (still works, expiry
  // stamped), old protector key enters overlap (sync still works).
  const reissued = await ctx.post(
    `/api/admin/platform/nodes/${SIM}/install-token`, {});
  assert.equal(reissued.status, 201);
  const reenrolled = await enroll(ctx, reissued.body.installToken);
  assert.equal(reenrolled.status, 201, JSON.stringify(reenrolled.body));
  const second = reenrolled.body.node;
  assert.notEqual(second.apiToken, first.apiToken);
  assert.notEqual(second.protectorKeyId, first.protectorKeyId);
  assert.equal((await receipt(ctx, first.apiToken, "heartbeat")).status, 200);
  const oldTokenRow = await ctx.db.prepare(
    "SELECT expires_at FROM platform_node_api_tokens WHERE id = ?",
  ).bind(first.apiTokenId).first();
  assert.ok(Date.parse(oldTokenRow.expires_at) > Date.now());
  const syncWith = async (keyId, token) => {
    const response = await handleCredentialMaterialSync(new Request(
      "https://worker.test/v1/internal/subscription/credential-materials", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(
          { channels: SIM_CHANNELS, protectorKeyId: keyId }),
      }), ctx.env);
    return response.status;
  };
  assert.equal(await syncWith(first.protectorKeyId, second.apiToken), 200);
  assert.equal(await syncWith(second.protectorKeyId, second.apiToken), 200);
  // Overlap window closed: old key id fails closed.
  await ctx.db.prepare(
    `UPDATE platform_node_protector_keys SET expires_at = ?
      WHERE id = ?`,
  ).bind(iso(Date.now() - 1000), first.protectorKeyId).run();
  assert.equal(await syncWith(first.protectorKeyId, second.apiToken), 409);
  // Admin protector rotation also overlaps, config pull shows it.
  const rotated = await ctx.post(
    `/api/admin/platform/nodes/${SIM}/protector/rotate`, {});
  assert.equal(rotated.status, 201);
  assert.ok(rotated.body.previousKeyOverlapExpiresAt);
  assert.equal(await syncWith(second.protectorKeyId, second.apiToken), 200);
  const configResponse = await handleNodeConfig(new Request(
    "https://worker.test/v1/internal/node/config", {
      headers: { authorization: `Bearer ${second.apiToken}` },
    }), ctx.env);
  const configBody = await configResponse.json();
  assert.equal(configBody.node.activeProtectorKeyId,
    rotated.body.protectorKeyId);
  assert.equal(configBody.node.previousProtectorKeyId,
    second.protectorKeyId);
});

test("backfill: state gate, claim CAS, failed counting", async (t) => {
  const ctx = await setup(t, { carriers: 3 });
  const registered = await registerSim(ctx);
  await enroll(ctx, registered.installToken);
  // Concurrent chunks: exactly one claims, done advances once.
  const runs = await Promise.allSettled([
    runBackfillChunk({
      db: ctx.db, env: ctx.env, nodeRef: SIM, limit: 1, now: Date.now(),
    }),
    runBackfillChunk({
      db: ctx.db, env: ctx.env, nodeRef: SIM, limit: 1, now: Date.now(),
    }),
  ]);
  assert.equal(runs.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(runs.filter((r) => r.status === "rejected"
    && r.reason.code === "node_backfill_in_progress").length, 1);
  let job = await ctx.db.prepare(
    "SELECT * FROM platform_node_backfill_jobs WHERE node_ref = ?",
  ).bind(SIM).first();
  assert.equal(job.done, 1);
  // A live claim blocks; an expired claim is taken over.
  await ctx.db.prepare(
    `UPDATE platform_node_backfill_jobs
        SET run_claim_id = 'nclaim_other', claim_expires_at = ?
      WHERE id = ?`,
  ).bind(iso(Date.now() + 60000), job.id).run();
  await assert.rejects(
    runBackfillChunk({
      db: ctx.db, env: ctx.env, nodeRef: SIM, limit: 1, now: Date.now(),
    }),
    (error) => error.code === "node_backfill_in_progress");
  await ctx.db.prepare(
    `UPDATE platform_node_backfill_jobs SET claim_expires_at = ?
      WHERE id = ?`,
  ).bind(iso(Date.now() - 1000), job.id).run();
  const resumed = await runBackfillChunk({
    db: ctx.db, env: ctx.env, nodeRef: SIM, limit: 1, now: Date.now(),
  });
  assert.equal(resumed.done, 2);
  // Disabled node mints nothing.
  await ctx.post(`/api/admin/platform/nodes/${SIM}/disable`, {});
  const materialsBefore = (await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM subscription_credential_materials",
  ).first()).n;
  await assert.rejects(
    runBackfillChunk({
      db: ctx.db, env: ctx.env, nodeRef: SIM, limit: 50, now: Date.now(),
    }),
    (error) => error.code === "node_not_accepting_backfill");
  assert.equal((await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM subscription_credential_materials",
  ).first()).n, materialsBefore);
  await ctx.post(`/api/admin/platform/nodes/${SIM}/enable`, {});
  // Failed counting: entitlement deleted mid-chunk (between claim
  // and mint batch) -> that carrier's 3 channels count failed and
  // the job lands in 'failed', not 'done'.
  let batches = 0;
  const sabotage = {
    prepare: (sql) => ctx.db.prepare(sql),
    batch: async (statements) => {
      batches += 1;
      if (batches === 2) {
        await ctx.db.prepare(
          "DELETE FROM platform_entitlements WHERE id = 'ent-3'",
        ).run();
      }
      return ctx.db.batch(statements);
    },
  };
  const failedRun = await runBackfillChunk({
    db: sabotage, env: ctx.env, nodeRef: SIM, limit: 50,
    now: Date.now(),
  });
  assert.equal(failedRun.state, "failed");
  assert.equal(failedRun.failed, 3);
  job = await ctx.db.prepare(
    "SELECT * FROM platform_node_backfill_jobs WHERE node_ref = ?",
  ).bind(SIM).first();
  assert.equal(job.state, "failed");
  assert.equal(job.failed, 3);
  assert.equal(await auditCount(ctx, SIM, "node.backfill_failed"), 1);
  // A fresh job converges clean (carrier set no longer has ent-3).
  const fresh = await createBackfillJob({
    db: ctx.db, actorRef: "admin-test", nodeRef: SIM, now: Date.now(),
  });
  const converged = await runBackfillChunk({
    db: ctx.db, env: ctx.env, nodeRef: SIM, jobId: fresh.jobId,
    limit: 50, now: Date.now(),
  });
  assert.equal(converged.state, "done");
  assert.equal(converged.failed, 0);
});

test("agent true flow: enroll -> sync marker -> metering marker -> receipts -> ready", async (t) => {
  const ctx = await setup(t, { carriers: 1 });
  const registered = await registerSim(ctx);
  const dir = await mkdtemp(join(tmpdir(), "node-skeleton-agent-"));
  const envFile = join(dir, "node-skeleton.env");
  const syncOkFile = join(dir, "credential-sync.ok");
  const meteringOkFile = join(dir, "node-metering.ok");
  // Fetch router standing in for the relay: real Worker handlers.
  const routeFetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const request = new Request(`https://worker.test${path}`, init);
    if (path.endsWith("/v1/internal/node/enroll")) {
      return handleNodeEnroll(request, ctx.env);
    }
    if (path.endsWith("/v1/internal/node/config")) {
      return handleNodeConfig(request, ctx.env);
    }
    if (path.endsWith("/v1/internal/node/backfill/run")) {
      return handleNodeBackfillRun(request, ctx.env);
    }
    if (path.endsWith("/v1/internal/node/receipts")) {
      return handleNodeReceipt(request, ctx.env);
    }
    throw new Error(`unexpected fetch ${path}`);
  };
  const config = resolveSkeletonAgentConfig({
    PLATFORM_METERING_WORKER_ORIGIN: "https://relay.example.com/api/write",
    PLATFORM_METERING_WORKER_INGRESS_KEY: "ingress",
    NODE_INSTALL_TOKEN: registered.installToken,
    NODE_SKELETON_ENV_FILE: envFile,
    NODE_SYNC_OK_FILE: syncOkFile,
    NODE_METERING_OK_FILE: meteringOkFile,
  });
  assert.equal(config.syncOkFile, syncOkFile);
  const ssOutput = [8443, 8444, 8445]
    .map((port) => `LISTEN 0 4096 0.0.0.0:${port} 0.0.0.0:*`).join("\n");
  // First run enrolls + drives backfill; markers do not exist yet,
  // so sync/metering receipts report not-ok and the node syncs.
  const first = await runSkeletonAgentOnce(config, {
    fetchFn: routeFetch, ssOutput,
  });
  assert.equal(first.enrolled, true);
  assert.equal(first.backfill.state, "done");
  assert.equal(first.state, "syncing");
  assert.equal(first.receipts.find((r) => r.kind === "sync").ok, false);
  assert.equal(existsSync(envFile), true);
  const enrollEnv = Object.fromEntries(
    readFileSync(envFile, "utf8").split("\n").filter(Boolean)
      .map((line) => {
        const eq = line.indexOf("=");
        return [line.slice(0, eq), line.slice(eq + 1)];
      }));
  assert.match(enrollEnv.NODE_API_TOKEN, /^napi_/);
  // Positional hy2,tuic,vless order for sync/metering, not render
  // priority order.
  const positional = [SIM_CHANNELS[1], SIM_CHANNELS[2], SIM_CHANNELS[0]];
  assert.equal(enrollEnv.CREDENTIAL_SYNC_CHANNELS, positional.join(","));
  assert.equal(enrollEnv.NODE_METERING_CHANNELS, positional.join(","));
  assert.equal(enrollEnv.NODE_METERING_NODE_REF, SIM);
  // Token-name unification helpers.
  assert.equal(resolveCredentialSyncToken(enrollEnv),
    enrollEnv.NODE_API_TOKEN);
  assert.equal(resolveMeteringToken({
    NODE_API_TOKEN: "napi_x",
    PLATFORM_METERING_WORKER_WRITE_TOKEN: "legacy",
  }), "napi_x");
  // Real credential-sync run against the real material handler,
  // env wired exactly like the units (enroll env wins).
  const hy2Path = join(dir, "hysteria.yaml");
  const tuicPath = join(dir, "mihomo.yaml");
  const xrayPath = join(dir, "xray.json");
  await writeFile(hy2Path, "auth:\n  type: userpass\n  userpass:\n");
  await writeFile(tuicPath,
    "listeners:\n  - name: tuic-in\n    type: tuic\n    users:\n");
  await writeFile(xrayPath, JSON.stringify({
    inbounds: [{ settings: { clients: [] } }],
  }));
  let syncAuth = null;
  let syncProtectorKeyId = null;
  const syncResult = await runCredentialSync({
    env: {
      ...enrollEnv,
      PLATFORM_METERING_WORKER_ORIGIN: "https://relay.example.com/api/write",
      PLATFORM_METERING_WORKER_INGRESS_KEY: "ingress",
      // Legacy names present but stale: enroll values must win.
      PLATFORM_METERING_WORKER_WRITE_TOKEN: "legacy-stale-token",
      CREDENTIAL_SYNC_HYSTERIA_CONFIG: hy2Path,
      CREDENTIAL_SYNC_MIHOMO_CONFIG: tuicPath,
      CREDENTIAL_SYNC_XRAY_CONFIG: xrayPath,
      NODE_SYNC_OK_FILE: syncOkFile,
    },
    fetchFn: async (url, init) => {
      syncAuth = init.headers.authorization;
      syncProtectorKeyId = JSON.parse(init.body).protectorKeyId;
      return handleCredentialMaterialSync(new Request(
        "https://worker.test/v1/internal/subscription/credential-materials",
        init), ctx.env);
    },
    deps: {
      execFileSync: (cmd, args) => (args[0] === "is-active"
        ? "active\n" : ""),
    },
  });
  assert.equal(syncResult.ok, true, JSON.stringify(syncResult));
  assert.equal(syncResult.materials, 3);
  assert.equal(syncAuth, `Bearer ${enrollEnv.NODE_API_TOKEN}`);
  assert.equal(syncProtectorKeyId, enrollEnv.NODE_PROTECTOR_KEY_ID);
  assert.equal(existsSync(syncOkFile), true);
  assert.equal(
    JSON.parse(readFileSync(xrayPath, "utf8"))
      .inbounds[0].settings.clients.length, 1);
  // Each protocol config got its own channel's material (positional
  // wiring): hy2 userpass + tuic users + xray client all populated.
  assert.match(readFileSync(hy2Path, "utf8"), /userpass:\n\s+\S+:/);
  assert.match(readFileSync(tuicPath, "utf8"),
    /users:\n\s+[0-9a-f-]{36}:/);
  // Real metering run: collectors stubbed at the boundary, recorder
  // is the real client posting node-counters with the enroll token.
  let meteringAuth = null;
  const meteringResult = await runNodeMeteringOnce({
    env: {
      ...enrollEnv,
      PLATFORM_METERING_WORKER_ORIGIN: "https://relay.example.com/api/write",
      PLATFORM_METERING_WORKER_INGRESS_KEY: "ingress",
      PLATFORM_METERING_WORKER_WRITE_TOKEN: "legacy-stale-token",
      NODE_METERING_OK_FILE: meteringOkFile,
    },
    deps: {
      collectors: ["hy2", "tuic", "vless"].map((key) => ({
        key,
        sourceRef: `sim_${key}`,
        collect: async () => ({
          ok: true, status: "ok", accountingMode: "delta",
          observations: [],
        }),
      })),
      readNicCounter: () => ({
        interfaceName: "eth0", rxBytes: 1000, txBytes: 2000,
        bootId: "boot-sim",
      }),
      fetchFn: async (url, init) => {
        meteringAuth = init.headers.authorization;
        return new Response(JSON.stringify({
          nodeMetering: { counters: [{ status: "recorded" }] },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  });
  assert.equal(meteringResult.ok, true, JSON.stringify(meteringResult));
  assert.equal(meteringAuth, `Bearer ${enrollEnv.NODE_API_TOKEN}`);
  assert.equal(existsSync(meteringOkFile), true);
  // Skeleton agent again: fresh markers -> receipts -> ready.
  const second = await runSkeletonAgentOnce(config, {
    fetchFn: routeFetch, ssOutput,
  });
  assert.equal(second.state, "ready");
  assert.ok(second.receipts.every((r) => r.ok));
  assert.equal((await ctx.db.prepare(
    "SELECT state FROM platform_node_skeleton WHERE node_ref = ?",
  ).bind(SIM).first()).state, "ready");
  // Template wiring is pinned: units set the same marker paths and
  // load the enroll env file after their own.
  for (const [file, needle] of [
    ["ops/node-skeleton/systemd/flylink-node-skeleton.service",
      "NODE_SYNC_OK_FILE=/var/lib/flylink-node/credential-sync.ok"],
    ["ops/node-skeleton/systemd/flylink-node-skeleton.service",
      "NODE_METERING_OK_FILE=/var/lib/flylink-node/node-metering.ok"],
    ["ops/jp-node/systemd/flylink-credential-sync.service",
      "EnvironmentFile=-/etc/flylink-node/node-skeleton.env"],
    ["ops/jp-node/systemd/flylink-credential-sync.service",
      "NODE_SYNC_OK_FILE=/var/lib/flylink-node/credential-sync.ok"],
    ["ops/node-metering/systemd/flylink-node-metering.service",
      "EnvironmentFile=-/etc/flylink-node/node-skeleton.env"],
    ["ops/node-metering/systemd/flylink-node-metering.service",
      "NODE_METERING_OK_FILE=/var/lib/flylink-node/node-metering.ok"],
  ]) {
    const text = await readFile(
      new URL(`../../../${file}`, import.meta.url), "utf8");
    assert.ok(text.includes(needle), `${file} missing ${needle}`);
  }
});

test("render true path: flag on/off byte-identical, scoped material, supply, formats", async (t) => {
  const ctx = await setup(t, { carriers: 1 });
  const registered = await registerSim(ctx);
  const enrolled = await enroll(ctx, registered.installToken);
  const token = enrolled.body.node.apiToken;
  await ctx.post(`/api/admin/platform/nodes/${SIM}/backfill/run`,
    { limit: 50 });
  for (const kind of ["listener", "sync", "metering"]) {
    await receipt(ctx, token, kind);
  }
  // Tenant + artifact over the carrier tenant-1 (material minted by
  // backfill for req-1), bundle-scoped to the sim channels.
  await ctx.db.batch([
    ctx.db.prepare(
      "ALTER TABLE subscription_tenants ADD COLUMN node_id TEXT"),
    ctx.db.prepare(
      `CREATE TABLE subscription_artifacts (
         id TEXT PRIMARY KEY, tenant_id TEXT, artifact_hash TEXT,
         artifact_prefix TEXT, status TEXT, refresh_count INTEGER,
         first_seen_at TEXT, last_seen_at TEXT,
         created_at TEXT, updated_at TEXT)`),
    ctx.db.prepare(
      `CREATE TABLE platform_subscription_supply (
         tenant_id TEXT PRIMARY KEY, own_mode TEXT, own_ids_json TEXT,
         third_party_mode TEXT, third_party_ids_json TEXT)`),
  ]);
  await ctx.db.prepare(
    "UPDATE subscription_tenants SET node_id = ? WHERE id = 'tenant-1'",
  ).bind(SIM_CHANNELS[0]).run();
  const artifactSecret = "synthetic-render-artifact";
  await ctx.db.prepare(
    `INSERT INTO subscription_artifacts
       (id, tenant_id, artifact_hash, artifact_prefix, status,
        refresh_count, created_at, updated_at)
     VALUES ('art-sim', 'tenant-1', ?, 'synth', 'active', 0, ?, ?)`,
  ).bind(createHash("sha256").update(artifactSecret).digest("hex"),
    iso(NOW), iso(NOW)).run();
  const secretServers = channelsInput(SIM_CHANNELS)
    .map((channel) => channel.serverConfig);
  const renderEnv = (flag) => ({
    ...ctx.env,
    SUBSCRIPTION_PROXY_CONFIG_JSON: JSON.stringify(
      { servers: secretServers }),
    ...(flag ? { NODE_RENDER_FROM_D1_ENABLED: "true" } : {}),
  });
  const pull = async (flag, kind) => {
    const response = await handleSubscriptionArtifact(
      new Request(`https://worker.test/sub/a/${artifactSecret}`),
      renderEnv(flag), artifactSecret, kind);
    return { status: response.status, text: await response.text() };
  };
  for (const kind of ["full", "provider", "profile"]) {
    const off = await pull(false, kind);
    const on = await pull(true, kind);
    assert.equal(off.status, 200, `${kind} flag off: ${off.text}`);
    assert.equal(on.status, 200, `${kind} flag on: ${on.text}`);
    assert.equal(on.text, off.text, `${kind} byte-identical`);
  }
  const full = await pull(true, "full");
  // Owned nodes render under the bilingual flag display name
  // (PR #1196 naming), numbered per country in render order; the
  // raw channel refs no longer appear in the subscription body.
  for (const label of ["🇯🇵 日本 Japan 01", "🇯🇵 日本 Japan 02",
    "🇯🇵 日本 Japan 03"]) {
    assert.ok(full.text.includes(label), label);
  }
  // Scoped per-order material applied (placeholder passwords gone).
  const placeholder = serverConfig(SIM_CHANNELS[1], "hysteria2", 8444)
    .password;
  assert.ok(!full.text.includes(placeholder));
  // Supply selection: only the hy2 channel, byte-identical on/off.
  await ctx.db.prepare(
    `INSERT INTO platform_subscription_supply VALUES
       ('tenant-1', 'list', ?, 'none', '[]')`,
  ).bind(JSON.stringify([SIM_CHANNELS[1]])).run();
  const supplyOff = await pull(false, "full");
  const supplyOn = await pull(true, "full");
  assert.equal(supplyOn.status, 200, supplyOn.text);
  assert.equal(supplyOn.text, supplyOff.text);
  assert.ok(supplyOn.text.includes(SIM_CHANNELS[1]));
  assert.ok(!supplyOn.text.includes(SIM_CHANNELS[0]));
  assert.ok(!supplyOn.text.includes(SIM_CHANNELS[2]));
  await ctx.db.prepare(
    "DELETE FROM platform_subscription_supply WHERE tenant_id = 'tenant-1'",
  ).run();
  // Equivalence endpoint = flip gate: equivalent while D1 mirrors
  // the secret package; differences named after disable.
  const equivalenceEnv = renderEnv(false);
  const equivalent = await renderEquivalence({
    db: ctx.db, env: equivalenceEnv, now: Date.now(),
  });
  assert.equal(equivalent.equivalent, true, JSON.stringify(equivalent));
  const viaAdmin = await ctx.admin(
    "/api/admin/platform/nodes/render-equivalence");
  assert.equal(viaAdmin.status, 200, JSON.stringify(viaAdmin.body));
  // Corrupt a ready authoritative channel: flag on -> whole 503,
  // flag off -> secret path untouched.
  await ctx.db.prepare(
    `UPDATE platform_node_channels SET protected_server_config = 'garbage'
      WHERE channel_ref = ?`,
  ).bind(SIM_CHANNELS[0]).run();
  assert.equal((await pull(true, "full")).status, 503);
  assert.equal((await pull(false, "full")).status, 200);
  const broken = await renderEquivalence({
    db: ctx.db, env: equivalenceEnv, now: Date.now(),
  });
  assert.equal(broken.equivalent, false);
  assert.deepEqual(broken.undecryptableShouldFail, [SIM_CHANNELS[0]]);
});

test("desktop + Admin inventory follow D1 state: slimmed secret, degrade, disable, retire", async (t) => {
  const ctx = await setup(t, { carriers: 1 });
  // Distribution/third-party tables (desktop third-party fallthrough
  // and the Admin distribution snapshot read them).
  const distSql = await readFile(new URL(
    "../migrations/0010_subscription_runtime_distribution.sql",
    import.meta.url), "utf8");
  // Only the third-party/distribution tables: the fixture already
  // carries a minimal subscription_tenants, so 0010's tenant
  // indexes do not apply here.
  await ctx.db.batch(splitMigrationStatements(distSql)
    .filter((sql) => /platform_(third_party|subscription_distribution)/
      .test(sql))
    .map((sql) => ctx.db.prepare(sql)));
  // JP adopted + ready, mirroring the secret package.
  const jpServers = channelsInput(JP_CHANNELS)
    .map((channel) => channel.serverConfig);
  const bwhServer = serverConfig(
    "channel-vultr-a-vless-reality-tcp", "vless", 443,
    { displayName: "BWH VLESS" });
  const adopted = await adoptLegacy(ctx, JP, JP_CHANNELS);
  const enrolled = await enroll(ctx, adopted.installToken);
  const token = enrolled.body.node.apiToken;
  for (const kind of ["listener", "sync", "metering"]) {
    await receipt(ctx, token, kind);
  }
  // Desktop entitlement binding + per-order material for req-1.
  await ctx.db.batch([
    ctx.db.prepare(
      `INSERT INTO platform_issuance_requests
         (id, account_id, entitlement_id, approval_ref, status, quantity,
          node_id, purpose, requested_by_ref, created_at, updated_at)
       VALUES ('req-1', 'acct', 'ent-1', 'approval-1', 'issued', 1,
               ?, 'test', 'admin-1', ?, ?)`)
      .bind(JP_CHANNELS[0], iso(NOW), iso(NOW)),
    ctx.db.prepare(
      `INSERT INTO platform_issued_subscription_links
         (id, request_id, tenant_ref, artifact_ref, status,
          created_at, updated_at)
       VALUES ('link-1', 'req-1', 'tenant-1', 'art-1', 'active', ?, ?)`)
      .bind(iso(NOW), iso(NOW)),
  ]);
  const protector = createPortalTotpSecretProtector({ key: PROTECTOR_KEY });
  for (const channelRef of JP_CHANNELS) {
    await ctx.db.batch([
      ctx.db.prepare(
        `INSERT INTO platform_portal_edge_credentials
           (request_id, edge_channel_ref, edge_credential_ref)
         VALUES ('req-1', ?, ?)`).bind(channelRef, `cred-${channelRef}`),
      ctx.db.prepare(
        `INSERT INTO subscription_credential_materials
           (credential_ref, protected_material)
         VALUES (?, ?)`).bind(`cred-${channelRef}`, protector.protect(
          JSON.stringify({
            uuid: "00000000-0000-4000-8000-000000000009",
            password: "synthetic-material-password",
          }))),
    ]);
  }
  const desktopEnv = (servers, flag) => ({
    ...ctx.env,
    SUBSCRIPTION_PROXY_CONFIG_JSON: JSON.stringify({ servers }),
    ...(flag ? { NODE_RENDER_FROM_D1_ENABLED: "true" } : {}),
  });
  const desktop = (servers, flag) => resolveEntitledNodeProjection(
    desktopEnv(servers, flag), {
      accountId: "acct",
      entitlement: { id: "ent-1", plan: "plan50", traffic_limit_bytes: 1000 },
      nodeId: JP_CHANNELS[0], mode: "auto",
      resolveHostname: async () => ["45.33.32.156"],
    });
  const inventory = async (servers, flag) => {
    const response = await handleAdminDistribution(
      new Request(
        "https://admin.test/api/admin/third-party-subscriptions/distribution"),
      desktopEnv(servers, flag), { now: Date.now() }, null);
    assert.equal(response.status, 200);
    return (await response.json()).owned.items;
  };
  const jpItems = (items) => items.filter(
    (item) => JP_CHANNELS.includes(item.originalName));

  // Flag off + full secret: legacy path issues JP, inventory has no
  // D1 state annotation.
  assert.ok((await desktop([bwhServer, ...jpServers], false)).projection);
  assert.ok(jpItems(await inventory([bwhServer, ...jpServers], false))
    .every((item) => item.available && item.nodeState === undefined));
  // Slimmed secret (JP only in D1): flag off loses JP on both
  // surfaces; flag on serves JP from D1 on both.
  assert.equal((await desktop([bwhServer], false)).code, "NODE_NOT_ENTITLED");
  assert.equal(jpItems(await inventory([bwhServer], false)).length, 0);
  const slimmed = await desktop([bwhServer], true);
  assert.ok(slimmed.projection, JSON.stringify(slimmed));
  assert.ok(new TextDecoder().decode(slimmed.projection)
    .includes("45.33.32.156"));
  let items = jpItems(await inventory([bwhServer], true));
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => item.available
    && item.nodeState === "ready" && item.nodeRef === JP));
  // Secret gone entirely: D1-only still issues + lists JP.
  assert.ok((await desktop([], true)).projection);
  assert.equal(jpItems(await inventory([], true)).length, 3);

  // Degraded (heartbeat stale, authoritative): desktop stops
  // issuing even with a stale secret entry present; inventory
  // keeps JP listed, unavailable, state degraded.
  await ctx.db.prepare(
    "UPDATE platform_node_skeleton SET heartbeat_at = ? WHERE node_ref = ?",
  ).bind(iso(Date.now() - 16 * 60000), JP).run();
  assert.equal((await desktop([bwhServer, ...jpServers], true)).code,
    "NODE_NOT_ENTITLED");
  items = jpItems(await inventory([bwhServer, ...jpServers], true));
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => !item.available
    && item.nodeState === "degraded"));
  // Recovery: fresh heartbeat -> ready -> issued again.
  await ctx.db.prepare(
    "UPDATE platform_node_skeleton SET heartbeat_at = ? WHERE node_ref = ?",
  ).bind(iso(Date.now()), JP).run();
  assert.ok((await desktop([bwhServer], true)).projection);

  // Undecryptable ready authoritative channel: desktop fails
  // closed (render grading), inventory marks it unreadable +
  // unavailable while siblings stay ready.
  const savedBlob = (await ctx.db.prepare(
    `SELECT protected_server_config FROM platform_node_channels
      WHERE channel_ref = ?`).bind(JP_CHANNELS[0]).first())
    .protected_server_config;
  await ctx.db.prepare(
    `UPDATE platform_node_channels SET protected_server_config = 'garbage'
      WHERE channel_ref = ?`).bind(JP_CHANNELS[0]).run();
  assert.equal((await desktop([bwhServer], true)).code,
    "GRANT_CONFIG_UNAVAILABLE");
  items = jpItems(await inventory([bwhServer], true));
  const broken = items.find((item) => item.originalName === JP_CHANNELS[0]);
  assert.equal(broken.available, false);
  assert.equal(broken.configUnreadable, true);
  assert.equal(broken.nodeState, "ready");
  assert.ok(items.filter((item) => item.originalName !== JP_CHANNELS[0])
    .every((item) => item.available && item.nodeState === "ready"));
  await ctx.db.prepare(
    `UPDATE platform_node_channels SET protected_server_config = ?
      WHERE channel_ref = ?`).bind(savedBlob, JP_CHANNELS[0]).run();
  assert.ok((await desktop([bwhServer], true)).projection);

  // Disable, then retire: desktop never issues, inventory syncs
  // the state and keeps the channels listed as unavailable.
  assert.equal((await ctx.post(
    `/api/admin/platform/nodes/${JP}/disable`, {})).body.state, "disabled");
  assert.equal((await desktop([bwhServer, ...jpServers], true)).code,
    "NODE_NOT_ENTITLED");
  items = jpItems(await inventory([bwhServer, ...jpServers], true));
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => !item.available
    && item.nodeState === "disabled"));
  assert.equal((await ctx.post(
    `/api/admin/platform/nodes/${JP}/retire`, {})).body.state, "retired");
  assert.equal((await desktop([bwhServer, ...jpServers], true)).code,
    "NODE_NOT_ENTITLED");
  items = jpItems(await inventory([bwhServer, ...jpServers], true));
  assert.ok(items.every((item) => !item.available
    && item.nodeState === "retired"));
});
