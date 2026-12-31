// Metering health (2026-12-30): sample freshness P1 (collector
// alive + traffic + no user samples), gap trace P2, daily
// reconciliation persistence + ratio anomaly P2, pre-0043 skip.
// Local Miniflare D1 only, synthetic rows.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  beijingDayWindow, evaluateMeteringHealth, evaluateSampleFreshness,
  reconciliationVerdict,
} from "../src/metering-health.mjs";
import { formatOpsAlertText } from "../src/ops-alerts.mjs";

globalThis.crypto ??= webcrypto;
const NODE = "node-vultr-jp-01";
const HY2 = "channel-vultr-jp-01-hy2";
// 2026-12-31 15:00 Beijing = 07:00 UTC.
const NOW = new Date("2026-12-31T07:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function setup(t, { with0043 = true } = {}) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "metering-health" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  if (with0043) await applyMigration(db, "0043_metering_health.sql");
  await db.batch([db.prepare(
    `CREATE TABLE platform_usage_samples (
       id TEXT PRIMARY KEY, source_ref TEXT, channel_ref TEXT,
       edge_credential_ref TEXT, account_id TEXT, entitlement_id TEXT,
       request_id TEXT, observed_at TEXT, interval_started_at TEXT,
       interval_ended_at TEXT, upload_bytes INTEGER,
       download_bytes INTEGER, total_bytes INTEGER,
       sample_digest TEXT UNIQUE, created_at TEXT)`)]);
  return { db };
}

let seq = 0;
async function heartbeat(db, key, atIso) {
  await db.prepare(
    `INSERT INTO platform_node_collector_heartbeats
       (node_ref, collector_key, last_seen_at, last_success_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(NODE, key, atIso, atIso, atIso).run();
}
async function nicSample(db, atIso, rx, tx) {
  seq += 1;
  await db.prepare(
    `INSERT INTO platform_node_traffic_samples
       (id, sample_digest, node_ref, counter_kind, counter_key,
        interval_started_at, interval_ended_at, observed_at,
        rx_delta_bytes, tx_delta_bytes, source_ref, created_at)
     VALUES (?, ?, ?, 'nic', 'eth0', ?, ?, ?, ?, ?, 'test', ?)`,
  ).bind(`nic${seq}`, `d${seq}`, NODE, atIso, atIso, atIso, rx, tx, atIso).run();
}
async function userSample(db, channel, atIso, up, down) {
  seq += 1;
  await db.prepare(
    `INSERT INTO platform_usage_samples
       (id, source_ref, channel_ref, observed_at, upload_bytes,
        download_bytes, total_bytes, sample_digest, created_at)
     VALUES (?, 'test', ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(`u${seq}`, channel, atIso, up, down, up + down, `ud${seq}`, atIso).run();
}
async function openAlerts(db) {
  const { results } = await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE state IN ('firing', 'acked') ORDER BY alert_key`).all();
  return results ?? [];
}

test("pure verdicts: freshness gates and reconciliation band", () => {
  const fresh = iso(NOW.getTime() - 60_000);
  assert.equal(evaluateSampleFreshness({
    heartbeatAt: fresh, lastSampleAt: iso(NOW.getTime() - 3600_000),
    trafficBytes: 5_000_000, now: NOW,
  }).firing, true);
  assert.equal(evaluateSampleFreshness({
    heartbeatAt: fresh, lastSampleAt: iso(NOW.getTime() - 3600_000),
    trafficBytes: 10, now: NOW,
  }).reason, "no_traffic");
  assert.equal(evaluateSampleFreshness({
    heartbeatAt: iso(NOW.getTime() - 3600_000),
    lastSampleAt: null, trafficBytes: 5_000_000, now: NOW,
  }).reason, "collector_not_fresh");
  assert.equal(reconciliationVerdict({
    userBytes: 250_000_000, nicBytes: 500_000_000,
  }).verdict, "ok");
  assert.equal(reconciliationVerdict({
    userBytes: 1_000_000, nicBytes: 500_000_000,
  }).verdict, "anomaly");
  assert.equal(reconciliationVerdict({
    userBytes: 0, nicBytes: 1000,
  }).verdict, "insufficient_data");
  const yesterday = beijingDayWindow(NOW, -1);
  assert.equal(yesterday.beijingDay, "2026-12-30");
  assert.equal(yesterday.startIso, "2026-12-29T16:00:00.000Z");
});

test("pre-0043 evaluator skips cleanly", async (t) => {
  const { db } = await setup(t, { with0043: false });
  const result = await evaluateMeteringHealth({ db, now: NOW });
  assert.equal(result.skipped, "pre_0043");
});

test("sample stale fires P1, recovery resolves", async (t) => {
  const { db } = await setup(t);
  await heartbeat(db, "user:hy2", iso(NOW.getTime() - 60_000));
  await userSample(db, HY2, iso(NOW.getTime() - 2 * 3600_000), 100, 900);
  await nicSample(db, iso(NOW.getTime() - 5 * 60_000), 3_000_000, 3_000_000);
  const result = await evaluateMeteringHealth({ db, now: NOW });
  assert.ok(result.desired.includes(`metering_sample_stale:${HY2}`));
  const open = await openAlerts(db);
  const alert = open.find((a) => a.kind === "metering_sample_stale");
  assert.equal(alert.severity, "P1");
  assert.match(formatOpsAlertText(alert, {}), /采集器还活着/);
  // Fresh sample lands: next tick resolves.
  await userSample(db, HY2, iso(NOW.getTime() - 60_000), 100, 900);
  await evaluateMeteringHealth({ db, now: NOW });
  const after = await openAlerts(db);
  assert.equal(after.some((a) => a.kind === "metering_sample_stale"), false);
});

test("quiet channel and dead collector do not fire sample-stale", async (t) => {
  const { db } = await setup(t);
  await heartbeat(db, "user:hy2", iso(NOW.getTime() - 60_000));
  // No traffic in window -> no fire.
  let result = await evaluateMeteringHealth({ db, now: NOW });
  assert.equal(result.desired.some(
    (k) => k.startsWith("metering_sample_stale")), false);
  // Traffic but heartbeat stale -> collector_stall owns it.
  await db.prepare(
    `UPDATE platform_node_collector_heartbeats
        SET last_success_at = ? WHERE collector_key = 'user:hy2'`,
  ).bind(iso(NOW.getTime() - 3600_000)).run();
  await nicSample(db, iso(NOW.getTime() - 5 * 60_000), 3_000_000, 3_000_000);
  result = await evaluateMeteringHealth({ db, now: NOW });
  assert.equal(result.desired.some(
    (k) => k.startsWith("metering_sample_stale")), false);
});

test("gap events surface as one P2 per channel per day", async (t) => {
  const { db } = await setup(t);
  for (const kind of ["counter_reset_detected", "baseline_recorded"]) {
    seq += 1;
    await db.prepare(
      `INSERT INTO platform_metering_gap_events
         (id, source_ref, channel_ref, event_kind, gap_started_at,
          gap_ended_at, gap_minutes, created_at)
       VALUES (?, 'test', ?, ?, ?, ?, 240, ?)`,
    ).bind(`gap${seq}`, HY2, kind,
      iso(NOW.getTime() - 5 * 3600_000), iso(NOW.getTime() - 3600_000),
      iso(NOW.getTime() - 3600_000)).run();
  }
  const result = await evaluateMeteringHealth({ db, now: NOW });
  assert.ok(result.desired.includes(`metering_gap:${HY2}:2026-12-31`));
  const alert = (await openAlerts(db)).find((a) => a.kind === "metering_gap");
  assert.equal(alert.severity, "P2");
  assert.match(formatOpsAlertText(alert, {}), /计量空窗 2 次/);
});

test("daily reconciliation persists and ratio anomaly fires P2", async (t) => {
  const { db } = await setup(t);
  const yesterdayNoon = "2026-12-30T04:00:00.000Z"; // Beijing 12:00
  await nicSample(db, yesterdayNoon, 250_000_000, 250_000_000);
  await userSample(db, HY2, yesterdayNoon, 1_000_000, 4_000_000);
  const result = await evaluateMeteringHealth({ db, now: NOW });
  const row = await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day = '2026-12-30' AND node_ref = ?`,
  ).bind(NODE).first();
  assert.equal(row.verdict, "anomaly");
  assert.equal(row.user_sample_rows, 1);
  assert.ok(result.desired.includes(
    `metering_reconciliation:${NODE}:2026-12-30`));
  const alert = (await openAlerts(db))
    .find((a) => a.kind === "metering_reconciliation");
  assert.equal(alert.severity, "P2");
  assert.match(formatOpsAlertText(alert, {}), /比例异常/);
});
