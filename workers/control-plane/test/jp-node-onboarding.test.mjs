// JP child node onboarding (minimal path): sync channel
// parameterisation, node-scoped internal tokens, node metering agent
// wiring, material backfill planner, secret package assembly.
// Synthetic data only; no production, no real tokens/material.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  resolveCredentialSyncChannels, DEFAULT_CREDENTIAL_SYNC_CHANNELS,
} from "../../../agent/credential-material-sync.mjs";
import {
  buildCollectors, buildProtocolCounters, collectProtocolCounters,
  parseProtocolCumulativeState, resolveNodeMeteringConfig,
  runNodeMeteringOnce, sumCollectorObservations,
  tuicCredentialMapFromStore, wrapProtocolStateStore,
  wrapTuicStateStore,
} from "../../../agent/node-metering-agent.mjs";
import {
  parseInternalNodeTokens, resolveInternalNodeAuth,
  internalAuthAllowsChannels,
} from "../src/internal-node-auth.mjs";
import { handleCredentialMaterialSync }
  from "../src/portal-subscription-routes.mjs";
import { handleMeteringCumulative, handleMeteringDelta }
  from "../src/business-write-routes.mjs";
import {
  JP_CHANNELS, planBackfill, buildBackfillStatements, runBackfill,
} from "../../../ops/jp-node/backfill-jp-materials.mjs";
import {
  assemblePackage, buildJpServers, comparePackages, parseEnvFile,
  parseSgpFlag, resolvePlaceholders, writePackages,
} from "../../../ops/jp-node/build-subscription-secret-package.mjs";

globalThis.crypto ??= webcrypto;

const JP_HY2 = "channel-vultr-jp-01-hy2";
const JP_TUIC = "channel-vultr-jp-01-tuic";
const JP_VLESS = "channel-vultr-jp-01-vless-reality-tcp";
const BWH_HY2 = "channel-vultr-a-hy2";
const GLOBAL_TOKEN = "synthetic-global-write-token-0001";
const JP_TOKEN = "synthetic-jp-node-token-00000001";
const NODE_TOKENS = JSON.stringify({
  "node-vultr-jp-01": { token: JP_TOKEN, channels: [JP_HY2, JP_TUIC, JP_VLESS] },
});

test("credential sync channels default to BWH, JP via env, malformed fails", () => {
  assert.deepEqual(resolveCredentialSyncChannels({}),
    [...DEFAULT_CREDENTIAL_SYNC_CHANNELS]);
  assert.deepEqual(
    resolveCredentialSyncChannels({ CREDENTIAL_SYNC_CHANNELS: "  " }),
    [...DEFAULT_CREDENTIAL_SYNC_CHANNELS]);
  assert.deepEqual(resolveCredentialSyncChannels({
    CREDENTIAL_SYNC_CHANNELS: `${JP_HY2}, ${JP_TUIC},${JP_VLESS}`,
  }), [JP_HY2, JP_TUIC, JP_VLESS]);
  assert.throws(() => resolveCredentialSyncChannels({
    CREDENTIAL_SYNC_CHANNELS: `${JP_HY2},${JP_TUIC}` }));
  assert.throws(() => resolveCredentialSyncChannels({
    CREDENTIAL_SYNC_CHANNELS: `${JP_HY2},${JP_HY2},${JP_VLESS}` }));
  assert.throws(() => resolveCredentialSyncChannels({
    CREDENTIAL_SYNC_CHANNELS: `${JP_HY2},bad channel!,${JP_VLESS}` }));
});

test("node token parsing drops malformed entries, never grants", async () => {
  assert.deepEqual(parseInternalNodeTokens({}), []);
  assert.deepEqual(
    parseInternalNodeTokens({ INTERNAL_NODE_TOKENS_JSON: "not json" }), []);
  assert.deepEqual(parseInternalNodeTokens({
    INTERNAL_NODE_TOKENS_JSON: JSON.stringify({
      "node-x": { token: "short", channels: [JP_HY2] },
      "node-y": { token: JP_TOKEN, channels: [] },
      "node-z": { token: JP_TOKEN, channels: ["bad channel!"] },
    }),
  }), []);
  const env = {
    CONTROL_PLANE_WRITE_TOKEN: GLOBAL_TOKEN,
    INTERNAL_NODE_TOKENS_JSON: NODE_TOKENS,
  };
  const req = (token) => new Request("https://worker.test/x", {
    headers: { authorization: `Bearer ${token}` } });
  assert.equal((await resolveInternalNodeAuth(req(GLOBAL_TOKEN), env)).kind,
    "global");
  const node = await resolveInternalNodeAuth(req(JP_TOKEN), env);
  assert.equal(node.kind, "node");
  assert.equal(node.nodeRef, "node-vultr-jp-01");
  assert.equal(await resolveInternalNodeAuth(req("wrong-token-00000000"), env),
    null);
  assert.ok(internalAuthAllowsChannels(node, [JP_HY2, JP_VLESS]));
  assert.ok(!internalAuthAllowsChannels(node, [JP_HY2, BWH_HY2]));
  assert.ok(!internalAuthAllowsChannels(node, []));
  // No node-token config: legacy behaviour only.
  const legacy = { CONTROL_PLANE_WRITE_TOKEN: GLOBAL_TOKEN };
  assert.equal(await resolveInternalNodeAuth(req(JP_TOKEN), legacy), null);
  assert.equal((await resolveInternalNodeAuth(req(GLOBAL_TOKEN), legacy)).kind,
    "global");
});

function emptyDb() {
  return {
    prepare() {
      return {
        bind() { return { async all() { return { results: [] }; } }; },
        async all() { return { results: [] }; },
      };
    },
  };
}

function syncReq(channels, token) {
  return new Request(
    "https://worker.test/v1/internal/subscription/credential-materials", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ channels }),
    });
}

test("credential material sync enforces node channel scope", async () => {
  const env = {
    CONTROL_DB: emptyDb(),
    CONTROL_PLANE_WRITE_TOKEN: GLOBAL_TOKEN,
    INTERNAL_NODE_TOKENS_JSON: NODE_TOKENS,
  };
  // JP token pulling a BWH channel: 403 fail-closed.
  const forbidden = await handleCredentialMaterialSync(
    syncReq([JP_HY2, BWH_HY2], JP_TOKEN), env);
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error, "node_channel_forbidden");
  // JP token pulling JP channels: passes.
  const ok = await handleCredentialMaterialSync(
    syncReq([JP_HY2, JP_TUIC, JP_VLESS], JP_TOKEN), env);
  assert.equal(ok.status, 200, await ok.clone().text());
  // Legacy global token still unrestricted (BWH transition).
  const legacy = await handleCredentialMaterialSync(
    syncReq([BWH_HY2], GLOBAL_TOKEN), env);
  assert.equal(legacy.status, 200);
  // No token / wrong token: 401.
  assert.equal((await handleCredentialMaterialSync(
    syncReq([JP_HY2], null), env)).status, 401);
  assert.equal((await handleCredentialMaterialSync(
    syncReq([JP_HY2], "wrong-token-00000000"), env)).status, 401);
  // Without node-token config, JP token means nothing (legacy).
  const noConfig = { ...env };
  delete noConfig.INTERNAL_NODE_TOKENS_JSON;
  assert.equal((await handleCredentialMaterialSync(
    syncReq([JP_HY2], JP_TOKEN), noConfig)).status, 401);
  assert.equal((await handleCredentialMaterialSync(
    syncReq([BWH_HY2], GLOBAL_TOKEN), noConfig)).status, 200);
});

async function meteringSetup(t) {
  const f = await fixture(t);
  for (const name of ["0003_agent_protocol_slice.sql",
    "0009_subscription_metering_slice.sql",
    "0013_usage_rollup_cycle_baseline.sql"]) {
    const sql = await readFile(
      new URL("../migrations/" + name, import.meta.url), "utf8");
    await f.db.batch(splitMigrationStatements(sql).map((s) => f.db.prepare(s)));
  }
  const now = new Date().toISOString();
  const validUntil = new Date(Date.now() + 86_400_000).toISOString();
  await f.db.batch([
    f.db.prepare(`CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      max_artifacts INTEGER NOT NULL DEFAULT 1, max_devices INTEGER NOT NULL DEFAULT 1,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`),
    f.db.prepare(`INSERT INTO platform_entitlements VALUES
      ('ent1','acct','data_pack','active','2026-01-01T00:00:00.000Z',?,1,1,100000,?,?)`)
      .bind(validUntil, now, now),
    f.db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
      edge_material_digest TEXT, ordinal INTEGER)`),
    f.db.prepare(`CREATE TABLE platform_portal_access_requests (
      id TEXT PRIMARY KEY, portal_user_ref TEXT, entitlement_ref TEXT,
      tenant_id TEXT, status TEXT)`),
    f.db.prepare(`INSERT INTO platform_portal_access_requests
      VALUES ('req1','acct','ent1','tenant1','delivered')`),
    f.db.prepare(`INSERT INTO platform_portal_edge_credentials
      VALUES ('req1',?,'cred-jp-1','sha256:x',0)`).bind(JP_VLESS),
    f.db.prepare(`INSERT INTO platform_issuance_requests VALUES
      ('req1','acct','ent1','approval1','issued',1,?,'data_pack','test',?,?,'{}')`)
      .bind(JP_VLESS, now, now),
    f.db.prepare(`INSERT INTO platform_issued_subscription_links VALUES
      ('link1','req1','tenant1','artifact1','active',?,?)`).bind(now, now),
  ]);
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    CONTROL_PLANE_WRITE_TOKEN: GLOBAL_TOKEN,
    INTERNAL_NODE_TOKENS_JSON: NODE_TOKENS,
  };
  return { ...f, env };
}

function meteringReq(path, body, token, key) {
  return new Request("https://worker.test" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "idempotency-key": key,
    },
    body: JSON.stringify(body),
  });
}

test("metering enforces node channel scope, legacy token still works", async (t) => {
  const { env } = await meteringSetup(t);
  const cumulative = (channelRef) => ({
    sourceRef: "jp01_xray_statsquery_user_traffic_cumulative_v1",
    channelRef, edgeCredentialRef: "cred-jp-1",
    accountId: "acct", entitlementId: "ent1", requestId: "req1",
    observedAt: "2026-12-28T00:00:00.000Z",
    cumulativeUploadBytes: 100, cumulativeDownloadBytes: 200,
  });
  // JP token reporting a BWH channel: 403.
  const forbidden = await handleMeteringCumulative(meteringReq(
    "/v1/internal/metering/cumulative", cumulative(BWH_HY2),
    JP_TOKEN, "jp-metering-key-0001"), env);
  assert.equal(forbidden.status, 403, await forbidden.clone().text());
  assert.equal((await forbidden.json()).error.code, "node_channel_forbidden");
  // JP token reporting its own channel: recorded.
  const ok = await handleMeteringCumulative(meteringReq(
    "/v1/internal/metering/cumulative", cumulative(JP_VLESS),
    JP_TOKEN, "jp-metering-key-0002"), env);
  assert.equal(ok.status, 200, await ok.clone().text());
  // Delta endpoint: JP token on BWH channel also 403.
  const deltaForbidden = await handleMeteringDelta(meteringReq(
    "/v1/internal/metering/delta", {
      sourceRef: "jp01_hysteria2_traffic_stats_delta_v1",
      channelRef: BWH_HY2, edgeCredentialRef: "cred-jp-1",
      observedAt: "2026-12-28T00:01:00.000Z",
      intervalStartedAt: "2026-12-28T00:00:00.000Z",
      intervalEndedAt: "2026-12-28T00:01:00.000Z",
      uploadBytes: 1, downloadBytes: 2,
    }, JP_TOKEN, "jp-metering-key-0003"), env);
  assert.equal(deltaForbidden.status, 403);
  // Legacy global token on any channel: still works (transition).
  const legacy = await handleMeteringCumulative(meteringReq(
    "/v1/internal/metering/cumulative",
    { ...cumulative(JP_VLESS), observedAt: "2026-12-28T00:02:00.000Z",
      cumulativeUploadBytes: 150, cumulativeDownloadBytes: 300 },
    GLOBAL_TOKEN, "jp-metering-key-0004"), env);
  assert.equal(legacy.status, 200, await legacy.clone().text());
});

test("node metering config defaults to JP channels and jp01 sources", () => {
  const config = resolveNodeMeteringConfig({});
  assert.deepEqual(config.channels,
    { hy2: JP_HY2, tuic: JP_TUIC, vless: JP_VLESS });
  assert.match(config.sourceRefs.hy2, /^jp01_/);
  assert.match(config.sourceRefs.tuic, /^jp01_/);
  assert.match(config.sourceRefs.vless, /^jp01_/);
  assert.throws(() => resolveNodeMeteringConfig({
    NODE_METERING_CHANNELS: `${JP_HY2},${JP_TUIC}` }));
});

test("node metering agent records cumulative via cumulative, delta via delta", async () => {
  const calls = [];
  const recorder = async (record) => { calls.push(["cumulative", record]); };
  recorder.recordDelta = async (record) => { calls.push(["delta", record]); };
  const collectors = [
    { key: "hy2", sourceRef: "jp01_hy2_src", collect: async () => ({
      ok: true, status: "collected", accountingMode: "delta",
      observations: [{ channelRef: JP_HY2, edgeCredentialRef: "c1",
        sourceRef: "hysteria2_traffic_stats", uploadBytes: 1,
        downloadBytes: 2, observedAt: "2026-12-28T00:00:00.000Z",
        intervalStartedAt: "2026-12-28T00:00:00.000Z",
        intervalEndedAt: "2026-12-28T00:01:00.000Z" }] }) },
    { key: "vless", sourceRef: "jp01_vless_src", collect: async () => ({
      ok: true, status: "collected", accountingMode: "cumulative",
      observations: [{ channelRef: JP_VLESS, edgeCredentialRef: "c2",
        sourceRef: "xray_statsquery_user_traffic", uploadBytes: 10,
        downloadBytes: 20, observedAt: "2026-12-28T00:00:00.000Z" }] }) },
  ];
  const result = await runNodeMeteringOnce({
    env: {}, deps: { recorder, collectors } });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map(([kind, r]) => [kind, r.sourceRef, r.channelRef]),
    [["delta", "jp01_hy2_src", JP_HY2],
     ["cumulative", "jp01_vless_src", JP_VLESS]]);
  // Dry run records nothing.
  calls.length = 0;
  const dry = await runNodeMeteringOnce({
    env: { NODE_METERING_DRY_RUN: "1" }, deps: { collectors } });
  assert.equal(dry.dryRun, true);
  assert.equal(calls.length, 0);
});

test("tuic credential map derives from sync material store shape", async (t) => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(tmpdir() + "/jp-tuic-map-");
  const path = dir + "/materials.json";
  await writeFile(path, JSON.stringify({ version: 1, records: [
    { credentialRef: `edgecred_req1_${JP_TUIC}`,
      material: { uuid: "uuid-jp", password: "x" } },
    { credentialRef: "edgecred_req1_channel-vultr-a-tuic",
      material: { uuid: "uuid-bwh", password: "y" } },
  ] }));
  assert.deepEqual(tuicCredentialMapFromStore(path, JP_TUIC),
    { "uuid-jp": `edgecred_req1_${JP_TUIC}` });
  assert.deepEqual(tuicCredentialMapFromStore(dir + "/missing.json", JP_TUIC),
    {});
});

test("backfill planner: missing only, deterministic refs, repair path", () => {
  const requests = [
    { requestId: "req1", entitlementRef: "ent1", maxOrdinal: 5 },
    { requestId: "req2", entitlementRef: "ent2", maxOrdinal: 2 },
  ];
  const existing = new Map([
    [`req1\0${JP_CHANNELS[0]}`,
      { ref: "edgecred_req1_existing", hasMaterial: true }],
    [`req1\0${JP_CHANNELS[1]}`,
      { ref: "edgecred_req1_repair", hasMaterial: false }],
    ...JP_CHANNELS.map((c) => [`req2\0${c}`,
      { ref: `ref-${c}`, hasMaterial: true }]),
  ]);
  const { plan, counts } = planBackfill(requests, existing);
  assert.deepEqual(counts, {
    requests: 2, alreadyComplete: 1, toBackfill: 1, materialRows: 2 });
  assert.equal(plan[0].missing.length, 2);
  const repair = plan[0].missing.find((m) => m.channel === JP_CHANNELS[1]);
  assert.equal(repair.ref, "edgecred_req1_repair");
  assert.equal(repair.repairOnly, true);
  const fresh = plan[0].missing.find((m) => m.channel === JP_CHANNELS[2]);
  assert.equal(fresh.ref, `edgecred_req1_${JP_CHANNELS[2]}`);
  assert.equal(fresh.repairOnly, false);
  // Deterministic: planning again yields identical refs.
  assert.deepEqual(planBackfill(requests, existing).plan, plan);
});

test("backfill statements are insert-or-ignore and carry no plaintext", () => {
  const statements = [];
  const db = { prepare: (sql) => ({ bind: (...params) => {
    const s = { sql, params }; statements.push(s); return s; } }) };
  const protector = { protect: (text) => `protected(${text.length})` };
  const planned = {
    requestId: "req1", entitlementRef: "ent1",
    missing: [{ channel: JP_TUIC, ref: "edgecred_req1_jp-tuic",
      repairOnly: false, ordinal: 6 }],
  };
  buildBackfillStatements(db, planned, {
    protector, at: "2026-12-28T00:00:00.000Z",
    materialFactory: () => ({ uuid: "uuid-1", password: "pass-1" }),
  });
  assert.equal(statements.length, 2);
  assert.match(statements[0].sql, /ON CONFLICT\(credential_ref\) DO NOTHING/);
  assert.match(statements[1].sql, /NOT EXISTS/);
  const allParams = JSON.stringify(statements.map((s) => s.params));
  assert.ok(!allParams.includes("pass-1"));
  assert.ok(!allParams.includes("uuid-1"));
});

test("backfill dry-run selects only and reports counts", async () => {
  const queries = [];
  const db = {
    prepare(sql) {
      queries.push(sql);
      const all = async () => (sql.includes("platform_portal_access_requests")
        ? { results: [{
          request_id: "req1", entitlement_ref: "ent1", max_ordinal: 2 }] }
        : { results: [] });
      return { bind() { return { all }; }, all };
    },
    async batch() { throw new Error("dry-run must not write"); },
  };
  const result = await runBackfill({ db, execute: false });
  assert.deepEqual(result, {
    dryRun: true, requests: 1, alreadyComplete: 0,
    toBackfill: 1, materialRows: 3, batches: 0 });
  assert.ok(queries.every((q) => /^\s*SELECT/.test(q)));
});

test("secret package assembly: JP entries, SGP switch, no placeholders", () => {
  const catalog = { servers: [
    { name: "channel-vultr-a-vless-reality-tcp", protocol: "vless",
      port: 8443, host: "${VULTR_HOST}", uuid: "${VULTR_UUID}",
      displayName: "BWH VLESS", subscriptionBundleRef: "vultr-production-a",
      credentialMode: "per-order", status: "online", lifecycle: "active",
      channelPool: "stable", strategyPriority: 10 },
    { name: "channel-sgp-a-hy2", protocol: "hysteria2", port: 10443,
      host: "sgp.example.test", password: "synthetic",
      displayName: "SGP HY2", subscriptionBundleRef: "vultr-production-a",
      credentialMode: "per-order", status: "online", lifecycle: "active",
      channelPool: "weak-network", strategyPriority: 20 },
  ] };
  const envValues = { VULTR_HOST: "bwh.example.test", VULTR_UUID: "uuid-bwh" };
  const kept = assemblePackage({ catalog, envValues, includeSgp: true });
  assert.equal(kept.summary.total, 5);
  assert.equal(kept.summary.sgpDropped, 0);
  const dropped = assemblePackage({ catalog, envValues, includeSgp: false });
  assert.equal(dropped.summary.total, 4);
  assert.equal(dropped.summary.sgpDropped, 1);
  assert.ok(!JSON.stringify(kept.servers).includes("${"));
  const jp = kept.servers.filter((s) => s.name.startsWith("channel-vultr-jp-01"));
  assert.equal(jp.length, 3);
  const vless = jp.find((s) => s.protocol === "vless");
  assert.equal(vless.host, "jp2.gccwebos.com");
  assert.equal(vless.strategyPriority, 15);
  assert.equal(vless.channelPool, "stable");
  assert.equal(vless.credentialMode, "per-order");
  assert.equal(vless.subscriptionBundleRef, "vultr-production-a");
  assert.ok(vless.realityOpts.publicKey.length > 20);
  assert.ok(vless.realityOpts.shortId.length >= 8);
  assert.equal(jp.find((s) => s.protocol === "hysteria2").channelPool,
    "weak-network");
  assert.equal(jp.find((s) => s.protocol === "tuic").channelPool, "canary");
  // Missing placeholder value: error names the variable, not any value.
  assert.throws(
    () => resolvePlaceholders({ host: "${MISSING_VAR}" }, {}),
    /MISSING_VAR/);
  assert.deepEqual(parseEnvFile("A=1\n# comment\nB=\"two\"\n"),
    { A: "1", B: "two" });
  // Equivalence comparison is structural.
  const diff = comparePackages({ servers: catalog.servers },
    { servers: kept.servers });
  assert.deepEqual(diff.onlyInB.sort(), jp.map((s) => s.name).sort());
  assert.deepEqual(buildJpServers().map((s) => s.name).sort(),
    [JP_HY2, JP_TUIC, JP_VLESS].sort());
});

test("registration SQL: one JP row, vless first, autoIssuance false", async () => {
  const sql = await readFile(new URL(
    "../../../ops/jp-node/register-node-vultr-jp-01.sql",
    import.meta.url), "utf8");
  assert.match(sql, /INSERT OR IGNORE INTO platform_edge_registered_nodes/);
  assert.match(sql, /'node-vultr-jp-01'/);
  assert.match(sql, /"autoIssuance":false/);
  const channelOrder = [JP_VLESS, JP_HY2, JP_TUIC]
    .map((c) => sql.indexOf(c));
  assert.ok(channelOrder[0] < channelOrder[1]
    && channelOrder[1] < channelOrder[2]);
  const rollback = await readFile(new URL(
    "../../../ops/jp-node/rollback-node-vultr-jp-01.sql",
    import.meta.url), "utf8");
  assert.match(rollback, /status = 'retired'/);
});

test("backfill converges after material landed but edge row did not (M1)", async () => {
  // In-memory D1 stand-in: materials ref->digest, edges key->row.
  // First execute dies after the first material insert (partial
  // failure between statements); re-run must bind the orphan digest
  // and a final dry-run must report nothing left to backfill.
  const materials = new Map();
  const edges = new Map();
  let failAfterFirstMaterial = true;
  const protector = { protect: (text) => `protected(${text.length})` };
  let seq = 0;
  const materialFactory = () => {
    seq += 1;
    return { uuid: `uuid-${seq}`, password: `pass-${seq}` };
  };
  const db = {
    prepare(sql) {
      const all = async (...params) => {
        if (sql.includes("platform_portal_access_requests")) {
          return { results: [{ request_id: "req1",
            entitlement_ref: "ent1", max_ordinal: 2 }] };
        }
        if (sql.includes("platform_portal_edge_credentials c")) {
          return { results: [...edges.values()].map((e) => ({
            request_id: e.requestId, channel: e.channel, ref: e.ref,
            material_digest: materials.get(e.ref) ?? null,
            has_material: materials.has(e.ref) ? 1 : 0 })) };
        }
        if (sql.includes("subscription_credential_materials")) {
          return { results: params
            .filter((ref) => materials.has(ref))
            .map((ref) => ({ ref, digest: materials.get(ref) })) };
        }
        return { results: [] };
      };
      return {
        bind(...params) {
          return { sql, params, all: () => all(...params) };
        },
        all: () => all(),
      };
    },
    async batch(statements) {
      for (const st of statements) {
        if (st.sql.includes("INSERT INTO subscription_credential_materials")) {
          if (!materials.has(st.params[0])) {
            materials.set(st.params[0], st.params[1]);
          }
          if (failAfterFirstMaterial) {
            failAfterFirstMaterial = false;
            throw new Error("simulated crash after material insert");
          }
        } else if (st.sql.includes("INSERT INTO platform_portal_edge_credentials")) {
          const [requestId, channel, ref, digest] = st.params;
          if (materials.get(ref) === digest
              && !edges.has(`${requestId}\0${channel}`)) {
            edges.set(`${requestId}\0${channel}`,
              { requestId, channel, ref, digest });
          }
        } else if (st.sql.includes("UPDATE platform_portal_edge_credentials")) {
          const [ref, digest, requestId, channel] = st.params;
          if (materials.get(ref) === digest) {
            edges.set(`${requestId}\0${channel}`,
              { requestId, channel, ref, digest });
          }
        }
      }
    },
  };
  await assert.rejects(
    runBackfill({ db, execute: true, protector, materialFactory }),
    /simulated crash/);
  assert.equal(materials.size, 1);
  assert.equal(edges.size, 0);
  const orphanDigest = [...materials.values()][0];
  // Re-run: converges, orphan digest bound (not re-minted).
  const second = await runBackfill(
    { db, execute: true, protector, materialFactory });
  assert.equal(second.toBackfill, 1);
  assert.equal(edges.size, 3);
  assert.equal(materials.size, 3);
  assert.ok([...edges.values()].some((e) => e.digest === orphanDigest));
  // Final dry-run: nothing left.
  const dry = await runBackfill({ db, execute: false });
  assert.equal(dry.toBackfill, 0);
  assert.equal(dry.alreadyComplete, 1);
});

test("secret package: SGP keep without SGP in input warns, 6-entry keep retains", () => {
  const bwh = { name: "channel-vultr-a-hy2", protocol: "hysteria2",
    port: 10443, host: "bwh.example.test", password: "synthetic",
    displayName: "BWH HY2", subscriptionBundleRef: "vultr-production-a",
    credentialMode: "per-order", status: "online", lifecycle: "active",
    channelPool: "weak-network", strategyPriority: 20 };
  const sgp = { ...bwh, name: "channel-sgp-a-hy2",
    displayName: "SGP HY2", host: "sgp.example.test" };
  const noSgp = assemblePackage({
    catalog: { servers: [bwh] }, envValues: {}, includeSgp: true });
  assert.equal(noSgp.summary.sgpInInput, 0);
  assert.match(noSgp.summary.sgpWarning, /bak-sgp-cleanup-20261211/);
  const sixEntry = assemblePackage({
    catalog: { servers: [bwh, sgp] }, envValues: {}, includeSgp: true });
  assert.equal(sixEntry.summary.sgpInInput, 1);
  assert.equal(sixEntry.summary.sgpKept, 1);
  assert.equal(sixEntry.summary.sgpWarning, null);
  assert.ok(sixEntry.servers.some((s) => s.name === "channel-sgp-a-hy2"));
  const dropped = assemblePackage({
    catalog: { servers: [bwh, sgp] }, envValues: {}, includeSgp: false });
  assert.equal(dropped.summary.sgpKept, 0);
  assert.equal(dropped.summary.sgpWarning, null);
  // --sgp flag is strict: typos fail instead of silently keeping.
  assert.equal(parseSgpFlag(undefined), true);
  assert.equal(parseSgpFlag("keep"), true);
  assert.equal(parseSgpFlag("drop"), false);
  assert.throws(() => parseSgpFlag("Keep"), /--sgp must be keep or drop/);
  assert.throws(() => parseSgpFlag("yes"), /--sgp must be keep or drop/);
  // JP entries carry template fields, production posture preserved.
  const jp = buildJpServers();
  for (const server of jp) {
    assert.deepEqual(server.credentialLifecycle, {
      addCredential: true, disableCredential: true,
      rotateCredential: true, restart: true });
    assert.equal(server.lifecycle, "active");
    assert.equal(server.requiresAppliedReceipt, undefined);
  }
  assert.equal(jp.find((s) => s.protocol === "vless")
    .stableProtocolApproved, true);
  assert.equal(jp.find((s) => s.protocol === "tuic")
    .stableProtocolApproved, false);
  assert.equal(jp.find((s) => s.protocol === "hysteria2")
    .runtimePolicy.trafficStats.listenEnv,
  "EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN");
});

test("metering dry-run strips hy2 clear and leaves TUIC state untouched (M4)", async () => {
  const hy2Calls = [];
  const tuicWrites = [];
  const env = {
    NODE_METERING_DRY_RUN: "1",
    EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN: "127.0.0.1:26080",
    EDGE_CREDENTIAL_MATERIAL_PATH: "/nonexistent/materials.json",
  };
  const collectors = buildCollectors(env, {
    hy2TrafficReader: async (args) => {
      hy2Calls.push(args);
      return { cred1: { tx: 10, rx: 20 } };
    },
    tuicStateStore: {
      async read() {
        return { initialized: true, lastObservedAt: "2026-12-28T00:00:00.000Z",
          connections: { c1: { edgeCredentialRef: "cred1",
            uploadBytes: 100, downloadBytes: 200,
            lastSeenAt: "2026-12-28T00:00:00.000Z" } } };
      },
      async write(state) { tuicWrites.push(state); },
    },
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ connections: [{ id: "c1",
        edgeCredentialRef: "cred1", upload: 150, download: 260 }] }),
    }),
    xraySnapshotReader: async () => ({
      accountingMode: "cumulative", observations: [] }),
  });
  const result = await runNodeMeteringOnce({ env, deps: { collectors } });
  assert.equal(result.dryRun, true);
  assert.equal(hy2Calls.length, 1);
  assert.equal(hy2Calls[0].clear, false);
  assert.equal(tuicWrites.length, 0);
  // Non-dry-run still clears (existing collector semantics).
  hy2Calls.length = 0;
  const liveCollectors = buildCollectors(
    { ...env, NODE_METERING_DRY_RUN: "" }, {
      hy2TrafficReader: async (args) => {
        hy2Calls.push(args);
        return {};
      },
      tuicStateStore: { async read() { return null; },
        async write() {} },
      fetchFn: async () => ({ ok: true,
        json: async () => ({ connections: [] }) }),
      xraySnapshotReader: async () => ({
        accountingMode: "cumulative", observations: [] }),
    });
  await liveCollectors[0].collect({});
  assert.equal(hy2Calls[0].clear, true);
});

test("TUIC state store wrapper self-heals corrupt state, dry-run read-only", async () => {
  const corrupt = {
    async read() { throw new SyntaxError("bad json"); },
    async write() { throw new Error("must not write"); },
  };
  const dry = wrapTuicStateStore(corrupt, { dryRun: true });
  assert.equal(await dry.read(), null);
  await dry.write({ any: true }); // dropped, no throw
  const live = wrapTuicStateStore(corrupt, { dryRun: false });
  assert.equal(await live.read(), null);
  const broken = {
    async read() { throw new Error("disk gone"); },
    async write() {},
  };
  await assert.rejects(
    wrapTuicStateStore(broken, {}).read(), /disk gone/);
});

test("node token reused as global or shared across nodes fails closed", async () => {
  const req = (token) => new Request("https://worker.test/x", {
    headers: { authorization: `Bearer ${token}` } });
  const sameAsGlobal = {
    CONTROL_PLANE_WRITE_TOKEN: JP_TOKEN,
    INTERNAL_NODE_TOKENS_JSON: NODE_TOKENS,
  };
  assert.equal(await resolveInternalNodeAuth(req(JP_TOKEN), sameAsGlobal),
    null);
  const shared = {
    CONTROL_PLANE_WRITE_TOKEN: GLOBAL_TOKEN,
    INTERNAL_NODE_TOKENS_JSON: JSON.stringify({
      "node-a": { token: JP_TOKEN, channels: [JP_HY2] },
      "node-b": { token: JP_TOKEN, channels: [JP_TUIC] },
    }),
  };
  assert.equal(await resolveInternalNodeAuth(req(JP_TOKEN), shared), null);
  assert.equal((await resolveInternalNodeAuth(req(GLOBAL_TOKEN), shared)).kind,
    "global");
});

test("sync systemd unit creates material store directory (M3)", async () => {
  const unit = await readFile(new URL(
    "../../../ops/jp-node/systemd/flylink-credential-sync.service",
    import.meta.url), "utf8");
  assert.match(unit, /^StateDirectory=flylink-node$/m);
  assert.match(unit,
    /EDGE_CREDENTIAL_MATERIAL_PATH=\/var\/lib\/flylink-node\/credential-materials\.json/);
  const health = await readFile(new URL(
    "../../../ops/jp-node/jp-node-health-check.sh", import.meta.url), "utf8");
  assert.match(health, /"diskUsedPct"/);
  assert.ok(!health.includes("diskFreePct"));
});

test("baseline package: keep/drop, no JP in baseline, JP in new package", async () => {
  const { mkdtemp, readFile: read, stat } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const bwh = { name: "channel-vultr-a-vless-reality-tcp",
    protocol: "vless", port: 8443, host: "${VULTR_HOST}",
    uuid: "${VULTR_UUID}", displayName: "BWH VLESS",
    subscriptionBundleRef: "vultr-production-a",
    credentialMode: "per-order", status: "online", lifecycle: "active",
    channelPool: "stable", strategyPriority: 10 };
  const sgp = { ...bwh, name: "channel-sgp-a-hy2", protocol: "hysteria2",
    host: "sgp.example.test", displayName: "SGP HY2" };
  const catalog = { servers: [bwh, sgp] };
  const envValues = { VULTR_HOST: "bwh.example.test", VULTR_UUID: "uuid-bwh" };
  for (const [includeSgp, baselineTotal, sgpInBaseline] of [
    [true, 2, true],
    [false, 1, false],
  ]) {
    const { servers, baseline, summary } = assemblePackage({
      catalog, envValues, includeSgp });
    // Baseline = pre-JP recoverable package: kept current entries only.
    assert.equal(baseline.servers.length, baselineTotal);
    assert.equal(summary.baselineTotal, baselineTotal);
    assert.ok(!baseline.servers.some(
      (s) => s.name.startsWith("channel-vultr-jp-01")));
    assert.equal(
      baseline.servers.some((s) => s.name === "channel-sgp-a-hy2"),
      sgpInBaseline);
    assert.ok(!JSON.stringify(baseline.servers).includes("${"));
    // New package = baseline + JP three entries.
    assert.equal(servers.length, baselineTotal + 3);
    assert.equal(
      servers.filter((s) => s.name.startsWith("channel-vultr-jp-01")).length,
      3);
    assert.deepEqual(
      servers.slice(0, baselineTotal).map((s) => s.name),
      baseline.servers.map((s) => s.name));
    // Persisted: baseline first, both 0600, contents match assembly.
    const dir = await mkdtemp(tmpdir() + "/jp-baseline-");
    const baselinePath = dir + "/package.baseline.json";
    const outPath = dir + "/package.json";
    const written = writePackages({
      baseline, servers, baselinePath, outPath });
    assert.equal(written.baselineTotal, baselineTotal);
    assert.equal(written.total, baselineTotal + 3);
    const baselineOnDisk = JSON.parse(await read(baselinePath, "utf8"));
    assert.deepEqual(baselineOnDisk.servers.map((s) => s.name),
      baseline.servers.map((s) => s.name));
    const outOnDisk = JSON.parse(await read(outPath, "utf8"));
    assert.deepEqual(outOnDisk.servers.map((s) => s.name),
      servers.map((s) => s.name));
    for (const path of [baselinePath, outPath]) {
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
  }
});

test("baseline write failure: JP package is not written", async () => {
  const { mkdtemp, access } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const catalog = { servers: [
    { name: "channel-vultr-a-hy2", protocol: "hysteria2", port: 10443,
      host: "bwh.example.test", password: "synthetic",
      displayName: "BWH HY2", subscriptionBundleRef: "vultr-production-a",
      credentialMode: "per-order", status: "online", lifecycle: "active",
      channelPool: "weak-network", strategyPriority: 20 },
  ] };
  const { servers, baseline } = assemblePackage({
    catalog, envValues: {}, includeSgp: false });
  const dir = await mkdtemp(tmpdir() + "/jp-baseline-fail-");
  const baselinePath = dir + "/package.baseline.json";
  const outPath = dir + "/package.json";
  const writes = [];
  assert.throws(() => writePackages({
    baseline, servers, baselinePath, outPath,
    writeFile: (path) => {
      writes.push(path);
      throw new Error("simulated baseline write failure");
    },
  }), /simulated baseline write failure/);
  assert.deepEqual(writes, [baselinePath]);
  await assert.rejects(access(outPath));
  // Baseline path must differ from --out (no self-overwrite),
  // including alias spellings of the same file.
  assert.throws(() => writePackages({
    baseline, servers, baselinePath: outPath, outPath,
  }), /must differ/);
  assert.throws(() => writePackages({
    baseline, servers, baselinePath: dir + "/./package.json", outPath,
  }), /must differ/);
  assert.throws(() => writePackages({
    baseline, servers,
    baselinePath: dir + "/sub/../package.json", outPath,
  }), /must differ/);
  // Invalid baseline (duplicate name) also blocks the JP package.
  const dup = { servers: [baseline.servers[0], baseline.servers[0]] };
  assert.throws(() => writePackages({
    baseline: dup, servers, baselinePath, outPath,
  }), /duplicate server name in baseline package/);
  await assert.rejects(access(outPath));
});

// ---- per-protocol split counters (0056) -------------------------

function memoryProtocolStore(initial = null) {
  let value = initial;
  return {
    async read() { return value; },
    async write(next) { value = next; },
    get value() { return value; },
  };
}

test("protocol counters: sums, synthesis advance/hold, vless direct", () => {
  assert.deepEqual(sumCollectorObservations([
    { uploadBytes: 3, downloadBytes: 4 },
    { uploadBytes: 1, downloadBytes: 2 },
    null, {},
  ]), { uploadBytes: 4, downloadBytes: 6 });
  // Garbage state sanitizes to zeros, never throws.
  assert.deepEqual(parseProtocolCumulativeState({
    protocols: { hy2: { rxBytes: -5, txBytes: 1e30 },
      tuic: { rxBytes: 7, txBytes: 8 } },
  }).protocols, {
    hy2: { rxBytes: 0, txBytes: 0 }, tuic: { rxBytes: 7, txBytes: 8 },
  });

  const config = resolveNodeMeteringConfig({});
  const state = {
    protocols: { hy2: { rxBytes: 100, txBytes: 200 },
      tuic: { rxBytes: 0, txBytes: 0 } },
  };
  const built = buildProtocolCounters({
    config, state, observedAt: "2027-01-02T00:01:00.000Z",
    collectedByKey: {
      hy2: { ok: true, observations: [
        { uploadBytes: 10, downloadBytes: 20 },
        { uploadBytes: 1, downloadBytes: 2 }] },
      tuic: { ok: false, observations: [] },
      vless: { ok: true, observations: [
        { uploadBytes: 1000, downloadBytes: 2000 }] },
    },
  });
  const byKey = new Map(built.counters.map((c) => [c.key, c]));
  // hy2 advanced by this run's delta sum on top of the synthesis.
  assert.equal(byKey.get(JP_HY2).cumulativeRxBytes, 111);
  assert.equal(byKey.get(JP_HY2).cumulativeTxBytes, 222);
  assert.equal(byKey.get(JP_HY2).kind, "protocol");
  assert.equal(byKey.get(JP_HY2).channelRef, JP_HY2);
  assert.equal(byKey.get(JP_HY2).trafficClass, "protocol");
  assert.match(byKey.get(JP_HY2).sourceRef, /_protocol_cumulative_v1$/);
  // tuic collect failed: synthesis held, still reported.
  assert.equal(byKey.get(JP_TUIC).cumulativeRxBytes, 0);
  assert.deepEqual(built.advanced, { hy2: true, tuic: false });
  assert.deepEqual(built.nextState.protocols.hy2,
    { rxBytes: 111, txBytes: 222 });
  // vless is the plain sum of the core's cumulative observations.
  assert.equal(byKey.get(JP_VLESS).cumulativeRxBytes, 1000);
  assert.equal(byKey.get(JP_VLESS).cumulativeTxBytes, 2000);

  // vless collect failed: counter omitted (never a fake reset).
  const noVless = buildProtocolCounters({
    config, state, collectedByKey: {
      hy2: { ok: true, observations: [] },
      tuic: { ok: true, observations: [] },
      vless: { ok: false, observations: [] },
    },
  });
  assert.equal(noVless.counters.some((c) => c.key === JP_VLESS), false);
  assert.equal(noVless.counters.length, 2);
});

test("protocol counter store: write failure falls back, read failure skips", async () => {
  const config = resolveNodeMeteringConfig({});
  const collectedByKey = {
    hy2: { ok: true, observations: [{ uploadBytes: 5, downloadBytes: 6 }] },
    tuic: { ok: true, observations: [] },
    vless: { ok: true, observations: [{ uploadBytes: 7, downloadBytes: 8 }] },
  };
  const failingWrite = {
    async read() {
      return { protocols: { hy2: { rxBytes: 100, txBytes: 100 },
        tuic: { rxBytes: 0, txBytes: 0 } } };
    },
    async write() { throw new Error("disk full"); },
  };
  const fellBack = await collectProtocolCounters({
    config, collectedByKey, deps: { protocolStateStore: failingWrite },
  });
  assert.equal(fellBack.summary.ok, false);
  assert.equal(fellBack.summary.status, "protocol_state_write_failed");
  const hy2 = fellBack.counters.find((c) => c.key === JP_HY2);
  // Pre-advance value: agent state and Worker cursor stay in sync.
  assert.equal(hy2.cumulativeRxBytes, 100);
  // vless is stateless: still reports its true core sum.
  assert.equal(
    fellBack.counters.find((c) => c.key === JP_VLESS)
      .cumulativeRxBytes, 7);

  const failingRead = {
    async read() { throw new Error("io error"); },
    async write() {},
  };
  const skipped = await collectProtocolCounters({
    config, collectedByKey, deps: { protocolStateStore: failingRead },
  });
  assert.deepEqual(skipped.counters, []);
  assert.equal(skipped.summary.status, "protocol_state_unreadable");
});

test("protocol state store wrapper self-heals corrupt state", async () => {
  const corrupt = {
    async read() { throw new SyntaxError("bad json"); },
    async write() { throw new Error("must not write"); },
  };
  const dry = wrapProtocolStateStore(corrupt, { dryRun: true });
  assert.equal(await dry.read(), null);
  await dry.write({ any: true }); // dropped, no throw
  const broken = {
    async read() { throw new Error("disk gone"); },
    async write() {},
  };
  await assert.rejects(
    wrapProtocolStateStore(broken, {}).read(), /disk gone/);
});

test("agent run reports protocol counters in the node-counters payload", async () => {
  const payloads = [];
  const recorder = async () => ({ status: "recorded" });
  recorder.recordDelta = async () => ({ status: "recorded" });
  recorder.recordNodeCounters = async (payload) => {
    payloads.push(payload);
    return { counters: payload.counters.map((c) => ({
      kind: c.kind, key: c.key, status: "calculated" })) };
  };
  const store = memoryProtocolStore(null);
  let hy2Fails = false;
  const collectors = [
    { key: "hy2", sourceRef: "jp01_hy2_src", collect: async () => (
      hy2Fails
        ? { ok: false, status: "collector_error", accountingMode: "delta",
            observations: [] }
        : { ok: true, status: "collected", accountingMode: "delta",
            observations: [{ channelRef: JP_HY2,
              edgeCredentialRef: "c1", uploadBytes: 10,
              downloadBytes: 20 }] }) },
    { key: "tuic", sourceRef: "jp01_tuic_src", collect: async () => ({
      ok: true, status: "collected", accountingMode: "delta",
      observations: [{ channelRef: JP_TUIC, edgeCredentialRef: "c2",
        uploadBytes: 1, downloadBytes: 2 }] }) },
    { key: "vless", sourceRef: "jp01_vless_src", collect: async () => ({
      ok: true, status: "collected", accountingMode: "cumulative",
      observations: [{ channelRef: JP_VLESS, edgeCredentialRef: "c3",
        uploadBytes: 100, downloadBytes: 200 }] }) },
  ];
  const deps = {
    recorder, collectors,
    protocolStateStore: store,
    readNicCounter: () => ({
      interfaceName: "eth0", rxBytes: 10_000, txBytes: 20_000,
      bootId: "boot-1",
    }),
  };
  const first = await runNodeMeteringOnce({ env: {}, deps });
  assert.equal(first.ok, true);
  assert.equal(first.summary.protocolCounters.ok, true);
  const firstByKey = new Map(
    payloads[0].counters.map((c) => [c.key, c]));
  assert.equal(firstByKey.get("eth0").kind, "nic");
  assert.equal(firstByKey.get(JP_HY2).cumulativeRxBytes, 10);
  assert.equal(firstByKey.get(JP_TUIC).cumulativeRxBytes, 1);
  assert.equal(firstByKey.get(JP_VLESS).cumulativeRxBytes, 100);
  // Second run: delta protocols accumulate, vless stays the
  // core's current cumulative sum.
  await runNodeMeteringOnce({ env: {}, deps });
  const secondByKey = new Map(
    payloads[1].counters.map((c) => [c.key, c]));
  assert.equal(secondByKey.get(JP_HY2).cumulativeRxBytes, 20);
  assert.equal(secondByKey.get(JP_TUIC).cumulativeRxBytes, 2);
  assert.equal(secondByKey.get(JP_VLESS).cumulativeRxBytes, 100);
  // hy2 collect fails: its synthesis holds at the last value.
  hy2Fails = true;
  const third = await runNodeMeteringOnce({ env: {}, deps });
  const thirdByKey = new Map(
    payloads[2].counters.map((c) => [c.key, c]));
  assert.equal(thirdByKey.get(JP_HY2).cumulativeRxBytes, 20);
  assert.equal(third.summary.protocolCounters.advanced.hy2, false);
  // Opt-out: no protocol counters, NIC still reported.
  payloads.length = 0;
  await runNodeMeteringOnce({
    env: { NODE_METERING_PROTOCOL_COUNTERS: "0" }, deps });
  assert.equal(payloads[0].counters.length, 1);
  assert.equal(payloads[0].counters[0].kind, "nic");
});
