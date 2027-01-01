// Batch 0 node protocol health filter: JP protocol collector
// heartbeat staleness removes that protocol from subscription
// renders (stateless read-time derivation), with supply-zero
// guard and fail-open on missing evidence. Synthetic fixture only.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  handleSubscriptionArtifact,
} from "../src/subscription-runtime-routes.mjs";
import {
  applyProtocolHealthFilter, collectorKeyForChannel,
  staleProtocolKeys,
} from "../src/node-protocol-health-filter.mjs";
import { DEFAULT_STALL_THRESHOLD_MS } from
  "../src/commerce/node-traffic-metering-isolated.mjs";

globalThis.crypto ??= webcrypto;

const sha256 = (v) => createHash("sha256").update(v).digest("hex");
const JP_HY2 = "channel-vultr-jp-01-hy2";
const JP_TUIC = "channel-vultr-jp-01-tuic";
const JP_VLESS = "channel-vultr-jp-01-vless-reality-tcp";
const NODE_REF = "node-vultr-jp-01";

const JP_SERVERS = [
  { name: JP_VLESS, id: JP_VLESS, protocol: "vless", type: "vless",
    host: "jp2.example.test", port: 8443, uuid: "synthetic-uuid-vless",
    displayName: "JP VLESS", subscriptionBundleRef: "vultr-production-a",
    status: "online", lifecycle: "active", channelPool: "stable",
    strategyPriority: 15, countryCode: "JP",
    realityOpts: { publicKey: "A".repeat(43), shortId: "0123abcd" } },
  { name: JP_HY2, id: JP_HY2, protocol: "hysteria2", type: "hysteria2",
    host: "jp2.example.test", port: 10443, password: "synthetic-hy2",
    displayName: "JP HY2", subscriptionBundleRef: "vultr-production-a",
    status: "online", lifecycle: "active", channelPool: "weak-network",
    strategyPriority: 20, countryCode: "JP" },
  { name: JP_TUIC, id: JP_TUIC, protocol: "tuic", type: "tuic",
    host: "jp2.example.test", port: 10444, uuid: "synthetic-uuid-tuic",
    password: "synthetic-tuic",
    displayName: "JP TUIC", subscriptionBundleRef: "vultr-production-a",
    status: "online", lifecycle: "active", channelPool: "canary",
    strategyPriority: 25, countryCode: "JP" },
];
const PROXY_CONFIG = JSON.stringify({ servers: JP_SERVERS });

async function setup(t, { withHeartbeatTable = true } = {}) {
  const f = await fixture(t);
  const migrations = ["0003_agent_protocol_slice.sql",
    "0009_subscription_metering_slice.sql",
    "0010_subscription_runtime_distribution.sql",
    "0013_usage_rollup_cycle_baseline.sql"];
  if (withHeartbeatTable) migrations.push("0036_node_traffic_metering_slice.sql");
  for (const name of migrations) {
    const sql = await readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
    await f.db.batch(splitMigrationStatements(sql).map((s) => f.db.prepare(s)));
  }
  // Pinned timestamps: the byte-equivalence test compares YAML
  // across independent setups, so tenant expiry must not drift.
  const now = "2027-01-01T00:00:00.000Z";
  const future = "2027-03-01T00:00:00.000Z";
  await f.db.batch([
    f.db.prepare(`INSERT INTO subscription_tenants VALUES
      ('tenant1','Tenant One','active',?,'',?,'shared-node',?,'pgsub_synth',NULL,?,?)`)
      .bind(future, JP_VLESS, sha256("pgsub_synthetic-token"), now, now),
    f.db.prepare(`INSERT INTO subscription_artifacts
      (id,tenant_id,artifact_hash,artifact_prefix,status,refresh_count,created_at,updated_at)
      VALUES ('art1','tenant1',?,'synth-art','active',0,?,?)`)
      .bind(sha256("synthetic-artifact-secret"), now, now),
  ]);
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    SUBSCRIPTION_PROXY_CONFIG_JSON: PROXY_CONFIG,
  };
  return { ...f, env };
}

async function setHeartbeat(db, collectorKey, lastSuccessAt) {
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO platform_node_collector_heartbeats
       (node_ref, collector_key, last_seen_at, last_success_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(node_ref, collector_key) DO UPDATE SET
       last_seen_at=excluded.last_seen_at,
       last_success_at=excluded.last_success_at,
       updated_at=excluded.updated_at`)
    .bind(NODE_REF, collectorKey, now, lastSuccessAt, now).run();
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const get = (path) => new Request("https://worker.test" + path);
const render = (env) => handleSubscriptionArtifact(
  get("/sub/a/synthetic-artifact-secret"), env, "synthetic-artifact-secret", "full");

test("collectorKeyForChannel maps the three JP channels", () => {
  assert.equal(collectorKeyForChannel(JP_HY2), "user:hy2");
  assert.equal(collectorKeyForChannel(JP_TUIC), "user:tuic");
  assert.equal(collectorKeyForChannel(JP_VLESS), "user:vless");
  assert.equal(collectorKeyForChannel("channel-other-ss"), null);
});

test("staleProtocolKeys: only a parseable timestamp past threshold proves stale", () => {
  const now = Date.now();
  const rows = [
    { node_ref: NODE_REF, collector_key: "user:vless", last_success_at: ago(16 * 60_000) },
    { node_ref: NODE_REF, collector_key: "user:hy2", last_success_at: ago(14 * 60_000) },
    { node_ref: NODE_REF, collector_key: "user:tuic", last_success_at: null },
    { node_ref: NODE_REF, collector_key: "nic", last_success_at: "not-a-date" },
  ];
  const stale = staleProtocolKeys(rows, now);
  assert.deepEqual([...stale], [`${NODE_REF}\0user:vless`]);
  // Exactly at the threshold is NOT stale (collector_stall uses >).
  const edge = staleProtocolKeys(
    [{ node_ref: NODE_REF, collector_key: "user:hy2",
      last_success_at: new Date(now - DEFAULT_STALL_THRESHOLD_MS).toISOString() }], now);
  assert.equal(edge.size, 0);
});

test("byte equivalence: fresh heartbeats render identical to no heartbeat rows and to missing table", async (t) => {
  const fresh = await setup(t);
  for (const key of ["user:vless", "user:hy2", "user:tuic", "nic"]) {
    await setHeartbeat(fresh.db, key, ago(60_000));
  }
  const freshRes = await render(fresh.env);
  assert.equal(freshRes.status, 200);
  const freshYaml = await freshRes.text();
  assert.match(freshYaml, /jp2\.example\.test/);

  const noRows = await setup(t);
  const noRowsRes = await render(noRows.env);
  assert.equal(noRowsRes.status, 200);
  assert.equal(await noRowsRes.text(), freshYaml);

  const noTable = await setup(t, { withHeartbeatTable: false });
  const noTableRes = await render(noTable.env);
  assert.equal(noTableRes.status, 200);
  assert.equal(await noTableRes.text(), freshYaml);
});

test("single stale protocol removes only that protocol", async (t) => {
  const { db, env } = await setup(t);
  await setHeartbeat(db, "user:vless", ago(60_000));
  await setHeartbeat(db, "user:hy2", ago(20 * 60_000));
  await setHeartbeat(db, "user:tuic", ago(60_000));
  const res = await render(env);
  assert.equal(res.status, 200);
  const yaml = await res.text();
  assert.doesNotMatch(yaml, /hysteria2/);
  assert.match(yaml, /vless/);
  assert.match(yaml, /tuic/);
});

test("all three protocols stale with third-party supply present: owned all removed, third-party kept", async (t) => {
  const { db } = await setup(t);
  for (const key of ["user:vless", "user:hy2", "user:tuic"]) {
    await setHeartbeat(db, key, ago(30 * 60_000));
  }
  const thirdParty = { name: "tp-node-1", thirdParty: true, protocol: "ss" };
  const servers = [...JP_SERVERS.map((s) => ({ ...s })), thirdParty];
  const result = await applyProtocolHealthFilter({ db, servers });
  assert.equal(result.guarded, false);
  assert.deepEqual(result.servers, [thirdParty]);
  assert.equal(result.removed.length, 3);
});

test("all three protocols stale with no other supply: guard keeps them (unit level)", async (t) => {
  const { db } = await setup(t);
  for (const key of ["user:vless", "user:hy2", "user:tuic"]) {
    await setHeartbeat(db, key, ago(30 * 60_000));
  }
  const servers = JP_SERVERS.map((s) => ({ ...s }));
  const result = await applyProtocolHealthFilter({ db, servers });
  assert.equal(result.guarded, true);
  assert.equal(result.servers.length, 3);
  assert.equal(result.removed.length, 3);
});

test("heartbeat recovery restores the protocol on the next render", async (t) => {
  const { db, env } = await setup(t);
  await setHeartbeat(db, "user:vless", ago(60_000));
  await setHeartbeat(db, "user:hy2", ago(20 * 60_000));
  await setHeartbeat(db, "user:tuic", ago(60_000));
  const staleYaml = await (await render(env)).text();
  assert.doesNotMatch(staleYaml, /hysteria2/);
  await setHeartbeat(db, "user:hy2", ago(5_000));
  const recoveredYaml = await (await render(env)).text();
  assert.match(recoveredYaml, /hysteria2/);
});

test("supply-zero guard: removing every usable server is refused at render level", async (t) => {
  const { db, env } = await setup(t);
  for (const key of ["user:vless", "user:hy2", "user:tuic"]) {
    await setHeartbeat(db, key, ago(30 * 60_000));
  }
  const res = await render(env);
  // Guard keeps the entries: render succeeds with all three rather
  // than 403 subscription_node_unavailable.
  assert.equal(res.status, 200);
  const yaml = await res.text();
  assert.match(yaml, /vless/);
  assert.match(yaml, /hysteria2/);
  assert.match(yaml, /tuic/);
});

test("fail-open: heartbeat rows with null last_success_at remove nothing", async (t) => {
  const { db, env } = await setup(t);
  for (const key of ["user:vless", "user:hy2", "user:tuic"]) {
    await setHeartbeat(db, key, null);
  }
  const res = await render(env);
  assert.equal(res.status, 200);
  const yaml = await res.text();
  assert.match(yaml, /vless/);
  assert.match(yaml, /hysteria2/);
  assert.match(yaml, /tuic/);
});

test("fail-open: heartbeat read failure renders unfiltered", async () => {
  const servers = JP_SERVERS.map((s) => ({ ...s }));
  const brokenDb = {
    prepare() { throw new Error("no such table"); },
  };
  const result = await applyProtocolHealthFilter({ db: brokenDb, servers });
  assert.equal(result.readOk, false);
  assert.equal(result.servers, servers);
  assert.equal(result.removed.length, 0);
});
