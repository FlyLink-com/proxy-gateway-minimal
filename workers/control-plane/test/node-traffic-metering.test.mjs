// Node-level traffic metering skeleton phase 1 (2026-12-28):
// cursor diff/reset/idempotency, heartbeat stall判定, quota
// percent/tiers, alert outbox dedupe + default-off delivery,
// node-token scope on the internal route, Admin data layer, agent
// NIC parsing + zero-traffic heartbeat + baseline clean restart.
// Synthetic fixture D1 only; no production, no real tokens.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  countingBytes, crossedQuotaTiers, diffNodeCounter, evaluateStall,
  nodeTrafficAdminProjection, quotaCycleWindow, quotaPercentUsed,
  recordNodeCountersIsolated, evaluateNodeTrafficAlertsIsolated,
  resolveOpsAlertDelivery, deliverOpsAlert, shouldNotifyAlert,
  formatOpsAlertText,
  pruneNodeTrafficSamplesIsolated,
} from "../src/commerce/node-traffic-metering-isolated.mjs";
import { handleNodeCounters } from "../src/node-metering-routes.mjs";
import {
  handleMeteringCumulative, handleMeteringDelta,
} from "../src/business-write-routes.mjs";
import {
  parseDefaultRouteInterface, parseProcNetDev, readNicCounter,
  resolveNodeMeteringConfig, runNodeMeteringOnce,
} from "../../../agent/node-metering-agent.mjs";

globalThis.crypto ??= webcrypto;

const JP = "node-vultr-jp-01";
const JP_CHANNELS = [
  "channel-vultr-jp-01-hy2", "channel-vultr-jp-01-tuic",
  "channel-vultr-jp-01-vless-reality-tcp",
];
const GLOBAL_TOKEN = "synthetic-global-token-0001";
const JP_TOKEN = "synthetic-jp-node-token-0001";

async function setup(t) {
  const f = await fixture(t);
  // Carrier tables first: 0040 rebuilds platform_ops_alerts, which
  // makes SQLite reparse fixture trigger bodies (skeleton precedent).
  await f.db.batch([
    `CREATE TABLE IF NOT EXISTS platform_entitlements (
       id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
       status TEXT NOT NULL, valid_from TEXT NOT NULL,
       valid_until TEXT NOT NULL,
       max_artifacts INTEGER NOT NULL DEFAULT 1,
       max_devices INTEGER NOT NULL DEFAULT 1,
       traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS checkout_fixture_legacy_mode (
       account_id TEXT, entitlement_id TEXT, mode TEXT,
       version INTEGER, purchase_allowed INTEGER)`,
  ].map((sql) => f.db.prepare(sql)));
  for (const name of ["0009_subscription_metering_slice.sql",
    "0013_usage_rollup_cycle_baseline.sql",
    "0036_node_traffic_metering_slice.sql",
    "0040_ops_alerts_phase1.sql"]) {
    const sql = await readFile(
      new URL("../migrations/" + name, import.meta.url), "utf8");
    await f.db.batch(
      splitMigrationStatements(sql).map((s) => f.db.prepare(s)));
  }
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    CONTROL_PLANE_WRITE_TOKEN: GLOBAL_TOKEN,
    INTERNAL_NODE_TOKENS_JSON: JSON.stringify({
      [JP]: { token: JP_TOKEN, channels: JP_CHANNELS },
    }),
  };
  return { ...f, env, epoch: 21 };
}

const nicCounter = (rx, tx, extra = {}) => ({
  kind: "nic", key: "eth0", trafficClass: "nic",
  sourceRef: "node_nic_cumulative_v1",
  cumulativeRxBytes: rx, cumulativeTxBytes: tx, ...extra,
});
const heartbeats = (ok = true) => [
  "user:hy2", "user:tuic", "user:vless", "nic",
].map((collectorKey) => ({ collectorKey, ok }));

test("pure diff: initialize, delta, no-delta, stale, reset, boot change", () => {
  const obs = (rx, tx, at, bootId = "boot-1") => ({
    cumulativeRxBytes: rx, cumulativeTxBytes: tx, bootId, observedAt: at,
  });
  assert.equal(diffNodeCounter(null, obs(100, 200, "2026-12-28T00:00:00Z"))
    .status, "cursor_initialized");
  const cursor = {
    rx_bytes: 100, tx_bytes: 200, boot_id: "boot-1", epoch: 0,
    observed_at: "2026-12-28T00:00:00.000Z",
  };
  const delta = diffNodeCounter(cursor, obs(350, 700, "2026-12-28T00:01:00Z"));
  assert.deepEqual([delta.status, delta.rxDelta, delta.txDelta],
    ["calculated", 250, 500]);
  assert.equal(diffNodeCounter(cursor, obs(100, 200, "2026-12-28T00:01:00Z"))
    .status, "no_delta");
  assert.equal(diffNodeCounter(cursor, obs(999, 999, "2026-12-28T00:00:00Z"))
    .status, "stale_observation");
  const reset = diffNodeCounter(cursor, obs(10, 20, "2026-12-28T00:02:00Z"));
  assert.deepEqual([reset.status, reset.epoch, reset.rxDelta],
    ["counter_reset_detected", 1, 0]);
  const boot = diffNodeCounter(
    cursor, obs(5000, 6000, "2026-12-28T00:02:00Z", "boot-2"));
  assert.equal(boot.status, "counter_reset_detected");
});

test("pure quota math: counting modes, percent, tiers, cycle window", () => {
  assert.equal(countingBytes("tx", 100n, 250n), 250n);
  assert.equal(countingBytes("rx", 100n, 250n), 100n);
  assert.equal(countingBytes("rx_tx", 100n, 250n), 350n);
  assert.equal(countingBytes("max_rx_tx", 100n, 250n), 250n);
  assert.equal(quotaPercentUsed(850n, 1000n), 85);
  assert.equal(quotaPercentUsed(1n, 0n), null);
  assert.deepEqual(crossedQuotaTiers(799n, 1000n, 80, 90), []);
  assert.deepEqual(crossedQuotaTiers(800n, 1000n, 80, 90), [80]);
  assert.deepEqual(crossedQuotaTiers(950n, 1000n, 80, 90), [80, 90]);
  assert.deepEqual(crossedQuotaTiers(1000n, 1000n, 80, 90), [80, 90, 100]);
  const window = quotaCycleWindow(
    { cycleAnchorAt: "2026-12-08T00:00:00.000Z", cycleMonths: 1 },
    new Date("2026-12-28T00:00:00.000Z"));
  assert.deepEqual(window, {
    cycleStartedAt: "2026-12-08T00:00:00.000Z",
    cycleEndedAt: "2027-01-08T00:00:00.000Z",
  });
  const clamped = quotaCycleWindow(
    { cycleAnchorAt: "2026-01-31T00:00:00.000Z", cycleMonths: 1 },
    new Date("2026-03-01T00:00:00.000Z"));
  assert.equal(clamped.cycleStartedAt, "2026-02-28T00:00:00.000Z");
  // N3: no drift -- the next boundary is Mar 31, not Mar 28.
  assert.equal(clamped.cycleEndedAt, "2026-03-31T00:00:00.000Z");
});

test("pure stall + notify dedupe", () => {
  const now = new Date("2026-12-28T01:00:00.000Z");
  assert.equal(evaluateStall({ lastSuccessAt: null, now }).reason,
    "never_reported");
  assert.equal(evaluateStall({
    lastSuccessAt: "2026-12-28T00:50:00.000Z", now }).stalled, false);
  assert.equal(evaluateStall({
    lastSuccessAt: "2026-12-28T00:44:00.000Z", now }).stalled, true);
  const stall = {
    kind: "collector_stall", state: "firing",
    last_notified_at: "2026-12-28T00:00:00.000Z",
  };
  // Phase 1: P1 re-notifies every 60 min while unacked.
  assert.equal(shouldNotifyAlert(stall, now), true);
  assert.equal(shouldNotifyAlert(stall,
    new Date("2026-12-28T00:30:00.000Z")), false);
  const quota = {
    kind: "node_quota", state: "firing",
    last_notified_at: "2026-12-28T00:00:00.000Z",
  };
  assert.equal(shouldNotifyAlert(quota,
    new Date("2027-01-01T00:00:00.000Z")), false); // once per tier/cycle
  assert.equal(shouldNotifyAlert({ ...stall, last_notified_at: null }, now),
    true);
});

test("alert delivery defaults to sending nothing", async () => {
  assert.equal(resolveOpsAlertDelivery({}).mode, "none");
  let calls = 0;
  const fetchFn = async () => { calls += 1; return { ok: true }; };
  const alert = {
    id: "a1", alert_key: "stall:x:nic", kind: "collector_stall",
    node_ref: JP, state: "firing", payload_json: "{}",
  };
  assert.deepEqual(await deliverOpsAlert({}, alert, fetchFn),
    { deliveryState: "disabled", sent: false, sentChannels: [] });
  assert.equal(calls, 0);
  // Selected but unconfigured: recorded, never a pretend send.
  assert.deepEqual(
    await deliverOpsAlert({ OPS_ALERT_CHANNEL: "telegram" }, alert, fetchFn),
    { deliveryState: "not_configured", sent: false, sentChannels: [] });
  assert.equal(calls, 0);
  const sent = await deliverOpsAlert({
    OPS_ALERT_CHANNEL: "email", OPS_ALERT_EMAIL_TO: "ops@example.test",
    OPS_ALERT_EMAIL_FROM: "Flink <ops@example.test>",
    RESEND_API_KEY: "synthetic-resend-key",
  }, alert, fetchFn);
  assert.deepEqual(sent,
    { deliveryState: "sent", sent: true, sentChannels: ["email"] });
  assert.equal(calls, 1);
});

test("ops alert text is plain Chinese (stall/quota/recovery)", () => {
  const stall = formatOpsAlertText({
    kind: "collector_stall", state: "firing", node_ref: JP,
    alert_key: "stall:node-vultr-jp-01:user:hy2",
    payload_json: JSON.stringify({
      collectorKey: "user:hy2", reason: "never_reported",
      thresholdMinutes: 15 }),
  });
  assert.match(stall, /【P1 计量】日本东京节点/);
  assert.match(stall, /日本东京节点的Hysteria2 用户计量从未上报/);
  assert.match(stall, /排查标识：stall:node-vultr-jp-01:user:hy2/);
  assert.doesNotMatch(stall, /collector_stall|never_reported/);
  const silent = formatOpsAlertText({
    kind: "collector_stall", state: "firing", node_ref: JP,
    alert_key: "stall:node-vultr-jp-01:nic",
    payload_json: JSON.stringify({
      collectorKey: "nic", reason: "silent", thresholdMinutes: 15,
      lastSuccessAt: "2026-12-28T00:00:00.000Z" }),
  });
  assert.match(silent, /网卡流量已超过 15 分钟没有上报/);
  const recovered = formatOpsAlertText({
    kind: "collector_stall", state: "resolved", node_ref: JP,
    alert_key: "stall:node-vultr-jp-01:user:tuic",
    payload_json: JSON.stringify({ collectorKey: "user:tuic" }),
  });
  assert.match(recovered, /【P1 计量】日本东京节点/);
  assert.match(recovered, /TUIC 用户计量已恢复正常上报/);
  const quota = formatOpsAlertText({
    kind: "node_quota", state: "firing", node_ref: JP,
    alert_key: "quota:node-vultr-jp-01:2026-12-28:90",
    payload_json: JSON.stringify({
      tierPct: 90, percentUsed: 91.2,
      usedBytes: "912000000000", quotaBytes: "1000000000000",
      cycleEndedAt: "2027-01-28T00:00:00.000Z" }),
  });
  assert.match(quota, /【P1 节点额度】日本东京节点本周期流量已用到/);
  assert.match(quota, /已用到 91\.2%/);
  assert.match(quota, /已用 912\.0 GB \/ 额度 1000\.0 GB/);
  // Unknown node/collector fall back to raw identifiers.
  const unknown = formatOpsAlertText({
    kind: "collector_stall", state: "firing", node_ref: "node-x-99",
    alert_key: "stall:node-x-99:custom",
    payload_json: JSON.stringify({ collectorKey: "custom", reason: "silent" }),
  });
  assert.match(unknown, /node-x-99的custom已超过 15 分钟/);
});

test("record counters: initialize, sample, idempotent replay, reset gap", async (t) => {
  const { db, epoch } = await setup(t);
  const base = { db, epoch, gateMode: "synthetic", nodeRef: JP };
  const first = await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(1000, 2000)], heartbeats: heartbeats(),
  });
  assert.equal(first.counters[0].status, "cursor_initialized");
  const second = await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:01:00.000Z", bootId: "boot-1",
    counters: [nicCounter(1600, 2900)], heartbeats: heartbeats(),
  });
  assert.deepEqual(
    [second.counters[0].status, second.counters[0].rxDeltaBytes,
      second.counters[0].txDeltaBytes],
    ["calculated", 600, 900]);
  // Replay of the same cumulative values at a later timestamp:
  // zero delta, no second sample.
  const replay = await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:02:00.000Z", bootId: "boot-1",
    counters: [nicCounter(1600, 2900)], heartbeats: heartbeats(),
  });
  assert.equal(replay.counters[0].status, "no_delta");
  // Exact replay (same observedAt) is stale.
  const stale = await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:02:00.000Z", bootId: "boot-1",
    counters: [nicCounter(9999, 9999)], heartbeats: heartbeats(),
  });
  assert.equal(stale.counters[0].status, "stale_observation");
  // Reset (reboot): cursor re-initializes, gap dropped, no sample.
  const reset = await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:03:00.000Z", bootId: "boot-2",
    counters: [nicCounter(10, 20)], heartbeats: heartbeats(),
  });
  assert.equal(reset.counters[0].status, "counter_reset_detected");
  const samples = await db.prepare(
    "SELECT COUNT(*) AS n, SUM(rx_delta_bytes) AS rx, "
    + "SUM(tx_delta_bytes) AS tx FROM platform_node_traffic_samples")
    .first();
  assert.deepEqual([samples.n, samples.rx, samples.tx], [1, 600, 900]);
  const hb = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_node_collector_heartbeats "
    + "WHERE last_success_at IS NOT NULL").first();
  assert.equal(hb.n, 4);
});

test("evaluator: stall + quota alerts dedupe, resolve, default no-send", async (t) => {
  const { db, epoch } = await setup(t);
  const base = { db, epoch, gateMode: "synthetic", nodeRef: JP };
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(0, 0)], heartbeats: heartbeats(),
  });
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:01:00.000Z", bootId: "boot-1",
    counters: [nicCounter(900, 900)], heartbeats: heartbeats(),
  });
  await db.prepare(
    `INSERT INTO platform_node_traffic_quotas VALUES
     (?, 'provider-vultr', 1000, 'tx', '2026-12-01T00:00:00.000Z', 1,
      'eth0', 80, 90, 1, 1, '2026-12-28T00:00:00.000Z', 'test')`)
    .bind(JP).run();
  // 20 minutes later: all collectors stalled + tx 900/1000 = 90%.
  const first = await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:21:00.000Z"),
  });
  assert.equal(first.deliveryMode, "none");
  assert.equal(first.notified, 0);
  assert.equal(first.firing.length, 6); // 4 stall + quota 80 + quota 90
  // Re-evaluate: same keys, no duplicates.
  await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:26:00.000Z"),
  });
  let rows = (await db.prepare(
    "SELECT alert_key, delivery_state FROM platform_ops_alerts "
    + "WHERE state='firing' ORDER BY alert_key").all()).results;
  assert.equal(rows.length, 6);
  assert.ok(rows.every((row) => row.delivery_state === "disabled"));
  // Collectors report again: stall alerts resolve, quota stays.
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:30:00.000Z", bootId: "boot-1",
    counters: [nicCounter(950, 950)], heartbeats: heartbeats(),
  });
  const third = await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:31:00.000Z"),
  });
  assert.equal(third.resolved.length, 4);
  rows = (await db.prepare(
    "SELECT alert_key FROM platform_ops_alerts WHERE state='firing' "
    + "ORDER BY alert_key").all()).results;
  assert.deepEqual(rows.map((row) => row.alert_key), [
    `quota:${JP}:2026-12-01T00:00:00.000Z:80`,
    `quota:${JP}:2026-12-01T00:00:00.000Z:90`,
  ]);
});

test("internal route: node token scope, global transition, gate", async (t) => {
  const { env } = await setup(t);
  const req = (token, body) => new Request(
    "https://worker.test/v1/internal/metering/node-counters", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "idempotency-key": "node-counters-test-key-1",
      },
      body: JSON.stringify(body),
    });
  const body = {
    nodeRef: JP, observedAt: "2026-12-28T00:00:00.000Z",
    bootId: "boot-1", counters: [nicCounter(100, 200)],
    heartbeats: heartbeats(),
  };
  assert.equal((await handleNodeCounters(req(JP_TOKEN, body), env)).status,
    200);
  // JP token reporting another node: 403 fail-closed.
  assert.equal((await handleNodeCounters(
    req(JP_TOKEN, { ...body, nodeRef: "node-bwh-us-a" }), env)).status, 403);
  // JP token naming a foreign channel: 403.
  assert.equal((await handleNodeCounters(req(JP_TOKEN, {
    ...body,
    counters: [nicCounter(100, 200, { channelRef: "channel-vultr-a-hy2" })],
  }), env)).status, 403);
  // Wrong token: 401. Global token: transition path still works.
  assert.equal((await handleNodeCounters(
    req("wrong-token-0000000000", body), env)).status, 401);
  assert.equal((await handleNodeCounters(req(GLOBAL_TOKEN, {
    ...body, observedAt: "2026-12-28T00:01:00.000Z",
    counters: [nicCounter(150, 260)],
  }), env)).status, 200);
});

test("admin projection: usage, percent, heartbeat state, byte TEXT", async (t) => {
  const { db, epoch } = await setup(t);
  const base = { db, epoch, gateMode: "synthetic", nodeRef: JP };
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(0, 0)], heartbeats: heartbeats(),
  });
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:01:00.000Z", bootId: "boot-1",
    agentVersion: "node-metering-agent/2",
    counters: [nicCounter(400, 850)], heartbeats: heartbeats(),
  });
  await db.prepare(
    `INSERT INTO platform_node_traffic_quotas VALUES
     (?, 'provider-vultr', 1000, 'tx', '2026-12-01T00:00:00.000Z', 1,
      'eth0', 80, 90, 1, 1, '2026-12-28T00:00:00.000Z', 'test')`)
    .bind(JP).run();
  const projection = await nodeTrafficAdminProjection(db, {
    now: new Date("2026-12-28T00:05:00.000Z"), env: {},
  });
  assert.equal(projection.schemaVersion, "admin-node-traffic/v1");
  assert.equal(projection.alertDeliveryMode, "none");
  const jp = projection.nodes.find((node) => node.nodeRef === JP);
  assert.equal(jp.usage.nicRxBytes, "400");
  assert.equal(jp.usage.nicTxBytes, "850");
  assert.equal(jp.usage.countedBytes, "850");
  assert.equal(jp.usage.percentUsed, 85);
  assert.equal(jp.usage.remainingBytes, "150");
  assert.ok(jp.heartbeats.every((hb) => hb.state === "ok"));
  assert.equal(jp.agentVersion, "node-metering-agent/2");
  const bwh = projection.nodes.find((node) => node.nodeRef === "node-bwh-us-a");
  assert.equal(bwh.quota, null);
  assert.equal(bwh.usage.state, "not_configured");
  assert.ok(bwh.heartbeats.every((hb) => hb.state === "never_reported"));
  assert.equal(bwh.agentVersion, null);
});

test("agent: NIC parsing, node ref derivation, zero-traffic heartbeat", async () => {
  const dev = [
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    "    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0",
    "  eth0: 5000000 100 0 0 0 0 0 0 7000000 100 0 0 0 0 0 0",
  ].join("\n");
  assert.deepEqual(parseProcNetDev(dev).eth0,
    { rxBytes: 5000000, txBytes: 7000000 });
  const route = [
    "Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT",
    "eth0 00000000 0101A8C0 0003 0 0 100 00000000 0 0 0",
    "eth1 00000000 0101A8C0 0003 0 0 10 00000000 0 0 0",
  ].join("\n");
  assert.equal(parseDefaultRouteInterface(route), "eth1");
  // M5: default-route interface without counters is an error,
  // never a silent fallback to another interface.
  assert.throws(() => readNicCounter({
    env: {}, deps: { procNetDevText: dev, procNetRouteText: route },
  }), /default-route interface eth1 has no counters/);
  assert.throws(() => readNicCounter({
    env: { NODE_METERING_INTERFACE: "ens9" },
    deps: { procNetDevText: dev, procNetRouteText: route },
  }), /configured interface ens9 has no counters/);
  const nic = readNicCounter({
    env: { NODE_METERING_INTERFACE: "eth0" },
    deps: { procNetDevText: dev, procNetRouteText: route,
      bootIdText: "boot-xyz\n" },
  });
  assert.equal(nic.interfaceName, "eth0");
  assert.equal(nic.bootId, "boot-xyz");

  assert.equal(resolveNodeMeteringConfig({}).nodeRef, JP);
  assert.equal(resolveNodeMeteringConfig({
    NODE_METERING_CHANNELS:
      "channel-vultr-a-hy2,channel-vultr-a-tuic,channel-vultr-a-vless-reality-tcp",
  }).nodeRef, "node-bwh-us-a");
  assert.equal(resolveNodeMeteringConfig({
    NODE_METERING_CHANNELS: "a-hy2,a-tuic,a-vless",
  }).nodeCountersEnabled, false);

  // Zero user observations still reports counters + heartbeats.
  const sent = [];
  const recorder = async () => {};
  recorder.recordDelta = async () => {};
  recorder.recordNodeCounters = async (payload) => {
    sent.push(payload);
    return { counters: [{ status: "cursor_initialized" }] };
  };
  const collectors = ["hy2", "tuic", "vless"].map((key) => ({
    key, sourceRef: `jp01_${key}_src`,
    collect: async () => ({
      ok: true, status: "ok", accountingMode: "delta", observations: [],
    }),
  }));
  const result = await runNodeMeteringOnce({
    env: {}, deps: { recorder, collectors,
      readNicCounter: () => ({
        interfaceName: "eth0", rxBytes: 5, txBytes: 7, bootId: "boot-1" }),
      observedAt: "2026-12-28T00:00:00.000Z" },
  });
  assert.equal(result.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].nodeRef, JP);
  assert.equal(sent[0].counters[0].cumulativeTxBytes, 7);
  assert.deepEqual(sent[0].heartbeats.map((hb) => hb.collectorKey),
    ["user:hy2", "user:tuic", "user:vless", "nic"]);
});

test("baseline clean restart: no lump, cursor moved, delta discarded", async (t) => {
  const { db, env } = await setup(t);
  const now = new Date().toISOString();
  // Seed a binding the metering scope resolver accepts (rollup path
  // is production-only, so seed credential + issuance + link).
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      max_artifacts INTEGER NOT NULL DEFAULT 1, max_devices INTEGER NOT NULL DEFAULT 1,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT NOT NULL, edge_channel_ref TEXT NOT NULL,
      edge_credential_ref TEXT NOT NULL,
      PRIMARY KEY (request_id, edge_channel_ref))`),
    db.prepare(`CREATE TABLE platform_portal_access_requests (
      id TEXT PRIMARY KEY, portal_user_ref TEXT)`),
  ]);
  await db.batch([
    db.prepare(`INSERT INTO platform_entitlements VALUES
      ('ent1','acct','data_pack','active','2026-01-01T00:00:00.000Z',
       '2027-01-01T00:00:00.000Z',1,1,1000000000,?,?)`).bind(now, now),
    db.prepare(`INSERT INTO platform_issuance_requests
      (id,account_id,entitlement_id,approval_ref,status,quantity,node_id,
       purpose,requested_by_ref,created_at,updated_at,metadata_json)
      VALUES ('req1','acct','ent1','appr1','issued',1,?,'test','test',?,?,'{}')`)
      .bind(JP, now, now),
    db.prepare(`INSERT INTO platform_issued_subscription_links
      (id,request_id,tenant_ref,artifact_ref,status,created_at,updated_at)
      VALUES ('link1','req1','acct','artifact1','active',?,?)`).bind(now, now),
    db.prepare(`INSERT INTO platform_portal_edge_credentials
      (request_id,edge_channel_ref,edge_credential_ref)
      VALUES ('req1',?,'cred1')`).bind(JP_CHANNELS[2]),
  ]);
  const req = (path, body, key) => new Request("https://worker.test" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${JP_TOKEN}`,
      "idempotency-key": key,
    },
    body: JSON.stringify(body),
  });
  const cumulative = (upload, download, at, extra = {}) => ({
    sourceRef: "jp01_xray_statsquery_user_traffic_cumulative_v1",
    channelRef: JP_CHANNELS[2], edgeCredentialRef: "cred1",
    observedAt: at, cumulativeUploadBytes: upload,
    cumulativeDownloadBytes: download, ...extra,
  });
  // Pre-outage cursor at 100/200.
  let res = await handleMeteringCumulative(req(
    "/v1/internal/metering/cumulative",
    cumulative(100, 200, "2026-12-23T00:00:00.000Z"), "baseline-key-000001"), env);
  assert.equal(res.status, 200, await res.clone().text());
  // Outage window accumulates to 100100/200200. Baseline run must
  // record NOTHING (no lump), only move the cursor.
  res = await handleMeteringCumulative(req(
    "/v1/internal/metering/cumulative",
    cumulative(100100, 200200, "2026-12-28T00:00:00.000Z",
      { baseline: true }), "baseline-key-000002"), env);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).metering.status, "baseline_recorded");
  let samples = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_usage_samples").first();
  assert.equal(samples.n, 0);
  // Normal collection after baseline counts only new traffic.
  res = await handleMeteringCumulative(req(
    "/v1/internal/metering/cumulative",
    cumulative(100150, 200260, "2026-12-28T00:01:00.000Z"),
    "baseline-key-000003"), env);
  assert.equal((await res.json()).metering.status, "calculated");
  samples = await db.prepare(
    "SELECT COUNT(*) AS n, SUM(total_bytes) AS total "
    + "FROM platform_usage_samples").first();
  assert.deepEqual([samples.n, samples.total], [1, 110]);
  // Delta baseline discards the read-and-cleared accumulation.
  res = await handleMeteringDelta(req("/v1/internal/metering/delta", {
    sourceRef: "jp01_hysteria2_traffic_stats_delta_v1",
    channelRef: JP_CHANNELS[0], edgeCredentialRef: "cred1",
    observedAt: "2026-12-28T00:02:00.000Z",
    intervalStartedAt: "2026-12-23T00:00:00.000Z",
    intervalEndedAt: "2026-12-28T00:02:00.000Z",
    uploadBytes: 5000, downloadBytes: 9000, baseline: true,
  }, "baseline-key-000004"), env);
  // cred1 is bound to the vless channel, so hy2 scope is denied;
  // either way nothing is recorded. Bind a hy2 credential and retry.
  if (res.status !== 200) {
    await db.prepare(`INSERT INTO platform_portal_edge_credentials
      (request_id,edge_channel_ref,edge_credential_ref)
      VALUES ('req1',?,'cred2')`).bind(JP_CHANNELS[0]).run();
    res = await handleMeteringDelta(req("/v1/internal/metering/delta", {
      sourceRef: "jp01_hysteria2_traffic_stats_delta_v1",
      channelRef: JP_CHANNELS[0], edgeCredentialRef: "cred2",
      observedAt: "2026-12-28T00:02:00.000Z",
      intervalStartedAt: "2026-12-23T00:00:00.000Z",
      intervalEndedAt: "2026-12-28T00:02:00.000Z",
      uploadBytes: 5000, downloadBytes: 9000, baseline: true,
    }, "baseline-key-000005"), env);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).metering.status, "baseline_discarded");
  }
  samples = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_usage_samples").first();
  assert.equal(samples.n, 1);
});

test("M1 evaluator query failure: throws, zero writes, no silent resolve", async (t) => {
  const { db, epoch } = await setup(t);
  const base = { db, epoch, gateMode: "synthetic", nodeRef: JP };
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(0, 0)], heartbeats: heartbeats(),
  });
  await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:21:00.000Z"),
  });
  const firingBefore = (await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_ops_alerts WHERE state='firing'")
    .first()).n;
  assert.ok(firingBefore > 0);
  await db.prepare("DROP TABLE platform_node_collector_heartbeats").run();
  await assert.rejects(evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:26:00.000Z"),
  }));
  const firingAfter = (await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_ops_alerts WHERE state='firing'")
    .first()).n;
  assert.equal(firingAfter, firingBefore); // nothing resolved/written
});

test("M2 retired node silence: stall_enabled=0 resolves and stays quiet", async (t) => {
  const { db, epoch } = await setup(t);
  const base = { db, epoch, gateMode: "synthetic", nodeRef: JP };
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(0, 0)], heartbeats: heartbeats(),
  });
  const first = await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:21:00.000Z"),
  });
  assert.equal(first.firing.length, 4);
  // Retirement: silence switch on (quota row inserted for the node).
  await db.prepare(
    `INSERT INTO platform_node_traffic_quotas
       (node_ref, quota_bytes, counting_mode, cycle_months, warn_pct_1,
        warn_pct_2, enabled, stall_enabled, updated_at)
     VALUES (?, 0, 'tx', 1, 80, 90, 0, 0, '2026-12-28T00:22:00.000Z')`)
    .bind(JP).run();
  const second = await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:26:00.000Z"),
  });
  assert.equal(second.firing.length, 0);
  assert.equal(second.resolved.length, 4);
  const third = await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T06:26:00.000Z"),
  });
  assert.equal(third.firing.length, 0); // no 6h re-fire after retirement
});

test("M3 future observedAt rejected on node-counters route", async (t) => {
  const { env } = await setup(t);
  const future = new Date(Date.now() + 60 * 60_000).toISOString();
  const res = await handleNodeCounters(new Request(
    "https://worker.test/v1/internal/metering/node-counters", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${JP_TOKEN}`,
        "idempotency-key": "node-counters-future-1",
      },
      body: JSON.stringify({
        nodeRef: JP, observedAt: future,
        counters: [nicCounter(1, 1)], heartbeats: heartbeats(),
      }),
    }), env);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "invalid_observed_at_future");
});

test("M5 quota sums filter by interface_name; N7 partial cycle flag", async (t) => {
  const { db, epoch } = await setup(t);
  const base = { db, epoch, gateMode: "synthetic", nodeRef: JP };
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(0, 0),
      nicCounter(0, 0, { key: "docker0" })],
    heartbeats: heartbeats(),
  });
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:01:00.000Z", bootId: "boot-1",
    counters: [nicCounter(100, 800),
      nicCounter(9000, 9000, { key: "docker0" })],
    heartbeats: heartbeats(),
  });
  await db.prepare(
    `INSERT INTO platform_node_traffic_quotas VALUES
     (?, 'provider-vultr', 1000, 'tx', '2026-12-01T00:00:00.000Z', 1,
      'eth0', 80, 90, 1, 1, '2026-12-28T00:00:00.000Z', 'test')`)
    .bind(JP).run();
  const projection = await nodeTrafficAdminProjection(db, {
    now: new Date("2026-12-28T00:05:00.000Z"), env: {},
  });
  const jp = projection.nodes.find((node) => node.nodeRef === JP);
  assert.equal(jp.usage.nicTxBytes, "800"); // docker0 excluded
  assert.equal(jp.usage.percentUsed, 80);
  assert.equal(jp.usage.partialCycle, true); // collection began Dec 28
  assert.equal(jp.quota.stallEnabled, true);
});

test("N1/N2 delivery backoff, per-channel dedupe, resolved notice", async (t) => {
  const now = new Date("2026-12-28T01:00:00.000Z");
  assert.equal(shouldNotifyAlert({
    kind: "collector_stall", state: "firing", delivery_state: "failed",
    last_attempt_at: "2026-12-28T00:50:00.000Z", last_notified_at: null,
  }, now), false);
  assert.equal(shouldNotifyAlert({
    kind: "collector_stall", state: "firing", delivery_state: "failed",
    last_attempt_at: "2026-12-28T00:29:00.000Z", last_notified_at: null,
  }, now), true);
  // Partial email+telegram success: retry skips the sent leg.
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    return { ok: !String(url).includes("telegram") };
  };
  const env = {
    OPS_ALERT_CHANNEL: "email+telegram",
    OPS_ALERT_EMAIL_TO: "ops@example.test",
    OPS_ALERT_EMAIL_FROM: "Flink <ops@example.test>",
    RESEND_API_KEY: "synthetic-resend-key",
    OPS_ALERT_TELEGRAM_BOT_TOKEN: "synthetic-bot-token",
    OPS_ALERT_TELEGRAM_CHAT_ID: "12345",
  };
  const alert = {
    id: "a2", alert_key: "stall:x:nic", kind: "collector_stall",
    node_ref: JP, state: "firing", payload_json: "{}",
  };
  const first = await deliverOpsAlert(env, alert, fetchFn);
  assert.deepEqual(first.sentChannels, ["email"]);
  assert.equal(first.deliveryState, "failed");
  calls.length = 0;
  await deliverOpsAlert(env, {
    ...alert,
    payload_json: JSON.stringify({ deliveredChannels: first.sentChannels }),
  }, fetchFn);
  // Phase 1 retries a failed round 3 times; email leg never re-sent.
  assert.equal(calls.length, 3);
  assert.ok(calls.every((url) => url.includes("telegram")));

  // Resolved stall sends one recovery notice when channel configured.
  const { db, epoch } = await setup(t);
  const base = { db, epoch, gateMode: "synthetic", nodeRef: JP };
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(0, 0)], heartbeats: heartbeats(),
  });
  const sentTexts = [];
  const okFetch = async (url, init) => {
    sentTexts.push(JSON.parse(init.body).text
      ?? JSON.parse(init.body).subject);
    return { ok: true };
  };
  await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env, fetchFn: okFetch,
    now: new Date("2026-12-28T00:21:00.000Z"),
  });
  const firingNotices = sentTexts.length;
  assert.ok(firingNotices > 0);
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:30:00.000Z", bootId: "boot-1",
    counters: [nicCounter(1, 1)], heartbeats: heartbeats(),
  });
  await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env, fetchFn: okFetch,
    now: new Date("2026-12-28T00:31:00.000Z"),
  });
  assert.ok(sentTexts.slice(firingNotices)
    .some((text) => String(text).includes("已恢复正常上报")));
});

test("N5 duplicate counter/heartbeat entries rejected explicitly", async (t) => {
  const { db, epoch } = await setup(t);
  await assert.rejects(recordNodeCountersIsolated({
    db, epoch, gateMode: "synthetic", nodeRef: JP,
    observedAt: "2026-12-28T00:00:00.000Z",
    counters: [nicCounter(1, 1), nicCounter(2, 2)], heartbeats: [],
  }), /invalid_node_counters_duplicate/);
  await assert.rejects(recordNodeCountersIsolated({
    db, epoch, gateMode: "synthetic", nodeRef: JP,
    observedAt: "2026-12-28T00:00:00.000Z", counters: [],
    heartbeats: [{ collectorKey: "nic", ok: true },
      { collectorKey: "nic", ok: true }],
  }), /invalid_node_heartbeats_duplicate/);
});

test("N8 production switch default off; prune isolation; 100 tier", async (t) => {
  const { db, env, epoch } = await setup(t);
  const prodEnv = {
    ...env, BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    MONEY_PAYMENT_PROVIDER: "xsd",
    // NODE_METERING_WRITE_PRODUCTION_ENABLED deliberately unset.
  };
  const res = await handleNodeCounters(new Request(
    "https://worker.test/v1/internal/metering/node-counters", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${JP_TOKEN}`,
        "idempotency-key": "node-counters-prod-off-1",
      },
      body: JSON.stringify({
        nodeRef: JP, observedAt: "2026-12-28T00:00:00.000Z",
        counters: [nicCounter(1, 1)], heartbeats: heartbeats(),
      }),
    }), prodEnv);
  assert.equal(res.status, 503);

  // Node prune never touches user samples.
  const base = { db, epoch, gateMode: "synthetic", nodeRef: JP };
  await recordNodeCountersIsolated({
    ...base, observedAt: "2025-01-01T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(0, 0)], heartbeats: heartbeats(),
  });
  await recordNodeCountersIsolated({
    ...base, observedAt: "2025-01-01T00:01:00.000Z", bootId: "boot-1",
    counters: [nicCounter(10, 10)], heartbeats: heartbeats(),
  });
  await db.prepare(
    `INSERT INTO platform_usage_samples
       (id,source_ref,channel_ref,edge_credential_ref,account_id,
        entitlement_id,request_id,observed_at,interval_started_at,
        interval_ended_at,upload_bytes,download_bytes,total_bytes,
        sample_digest,created_at)
     VALUES ('u1','src','chan','cred','acct','ent','req',
       '2025-01-01T00:00:00.000Z','2025-01-01T00:00:00.000Z',
       '2025-01-01T00:01:00.000Z',1,1,2,'digest-u1',
       '2025-01-01T00:01:00.000Z')`).run();
  const pruned = await pruneNodeTrafficSamplesIsolated({
    db, epoch, gateMode: "synthetic", retentionDays: 30,
    now: new Date("2026-12-28T00:00:00.000Z"),
  });
  assert.equal(pruned.deleted, 1);
  assert.equal((await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_usage_samples").first()).n, 1);

  // 100% tier fires in evaluation.
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:00:00.000Z", bootId: "boot-1",
    counters: [nicCounter(10, 10)], heartbeats: heartbeats(),
  });
  await recordNodeCountersIsolated({
    ...base, observedAt: "2026-12-28T00:01:00.000Z", bootId: "boot-1",
    counters: [nicCounter(1010, 1010)], heartbeats: heartbeats(),
  });
  await db.prepare(
    `INSERT INTO platform_node_traffic_quotas VALUES
     (?, 'provider-vultr', 1000, 'tx', '2026-12-01T00:00:00.000Z', 1,
      'eth0', 80, 90, 1, 1, '2026-12-28T00:00:00.000Z', 'test')`)
    .bind(JP).run();
  const evaluated = await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:02:00.000Z"),
  });
  assert.ok(evaluated.firing.includes(
    `quota:${JP}:2026-12-01T00:00:00.000Z:100`));
});

test("relay allowlist forwards node-counters like user metering", async () => {
  const { resolveRelayMoneyRoute } = await import(
    "../src/relay-money-entry.mjs");
  assert.deepEqual(
    resolveRelayMoneyRoute(
      "/api/write/v1/internal/metering/node-counters", ""),
    { workerPath: "/v1/internal/metering/node-counters",
      kind: "metering_write", method: "POST" });
});

test("P2 regression: metering evaluator never resolves node_degraded", async (t) => {
  const { db, epoch } = await setup(t);
  await db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, node_ref, subject_ref, severity, state,
     first_fired_at, delivery_state, payload_json)
    VALUES ('deg-regression', 'node_degraded:${JP}', 'node_degraded',
      '${JP}', '${JP}', 'P0', 'firing', '2026-12-28T00:00:00.000Z',
      'sent', '{}')`).run();
  await evaluateNodeTrafficAlertsIsolated({
    db, epoch, gateMode: "synthetic", env: {},
    now: new Date("2026-12-28T00:05:00.000Z"),
  });
  const row = await db.prepare(
    "SELECT state FROM platform_ops_alerts WHERE id = 'deg-regression'",
  ).first();
  assert.equal(row.state, "firing");
});
