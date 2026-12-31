// Metering reconciliation detail section: rides ops-alerts/health
// as meteringReconciliation (relay Hobby cap, #1230 precedent),
// same ops.read|node.read gate, not_collected degrade, verdict
// ok/warn/bad mapping, gap-event counts per Beijing day.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  meteringReconciliationProjection,
  reconciliationDisplayVerdict,
} from "../src/admin-metering-reconciliation.mjs";
import { handleAdminOpsAlerts }
  from "../src/admin-ops-alert-routes.mjs";

globalThis.crypto ??= webcrypto;
const GB = 1_000_000_000;

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function routeDb(t, { migrations = [] } = {}) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "metering-recon-section" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await db.prepare(`CREATE TABLE platform_accounts (
    id TEXT PRIMARY KEY, metadata_json TEXT)`).run();
  await db.batch([
    db.prepare("INSERT INTO platform_accounts VALUES ('plain', '{}')"),
    db.prepare(`INSERT INTO platform_accounts VALUES ('ops', ?)`)
      .bind(JSON.stringify({ ops_capabilities: ["ops.read"] })),
    db.prepare(`INSERT INTO platform_accounts VALUES ('node', ?)`)
      .bind(JSON.stringify({ node_capabilities: ["node.read"] })),
    db.prepare(`CREATE TABLE platform_ops_alerts (
      id TEXT PRIMARY KEY, alert_key TEXT, kind TEXT,
      severity TEXT, state TEXT, first_fired_at TEXT)`),
    db.prepare(`CREATE TABLE platform_payment_orders (
      payment_order_ref TEXT PRIMARY KEY, payment_method TEXT,
      status TEXT, provider_order_ref TEXT, created_at TEXT,
      updated_at TEXT)`),
  ]);
  for (const m of migrations) await applyMigration(db, m);
  return db;
}

function healthGet(db, accountRef) {
  return handleAdminOpsAlerts(
    new Request(
      "https://worker.test/api/admin/platform/ops-alerts/health"),
    { CONTROL_DB: db },
    { now: Date.parse("2026-12-31T00:00:00.000Z") },
    { subject: "admin-1", accountRef });
}

async function insertDay(db, {
  day, node = "node-vultr-jp-01", up = 10 * GB, down = 30 * GB,
  rx = 55 * GB, tx = 45 * GB, ratio = 0.4, verdict = "ok",
}) {
  await db.prepare(
    `INSERT INTO platform_metering_daily_reconciliation
       (beijing_day, node_ref, user_upload_bytes,
        user_download_bytes, user_sample_rows, nic_rx_bytes,
        nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, 7, ?, ?, '{}', ?, ?,
             '2026-12-31T00:00:00.000Z',
             '2026-12-31T00:00:00.000Z')`,
  ).bind(day, node, up, down, rx, tx, ratio, verdict).run();
}

test("verdict mapping: ok/warn/bad, unknown never ok", () => {
  assert.equal(reconciliationDisplayVerdict("ok"), "ok");
  assert.equal(reconciliationDisplayVerdict("insufficient_data"), "warn");
  assert.equal(reconciliationDisplayVerdict("anomaly"), "bad");
  assert.equal(reconciliationDisplayVerdict("something_new"), "warn");
  assert.equal(reconciliationDisplayVerdict(null), "warn");
});

test("health ride-along: days, ratio, verdicts, gap counts", async (t) => {
  const db = await routeDb(t, {
    migrations: ["0043_metering_health.sql"],
  });
  // Japan first-round shape: ratios ~0.39-0.41, verdict ok.
  await insertDay(db, { day: "2026-12-28", ratio: 0.387 });
  await insertDay(db, { day: "2026-12-29", ratio: 0.406 });
  await insertDay(db, { day: "2026-12-30", ratio: 0.412 });
  await insertDay(db, {
    day: "2026-12-27", up: 0, down: 0, rx: 10, tx: 10,
    ratio: null, verdict: "insufficient_data",
  });
  await insertDay(db, {
    day: "2026-12-26", ratio: 0.02, verdict: "anomaly",
  });
  // Two gap events on Beijing 2026-12-29 (UTC 12-28 17:00 and
  // 12-29 10:00), one on a foreign channel (must not count),
  // one on Beijing 2026-12-30.
  const gap = (id, channel, at) => db.prepare(
    `INSERT INTO platform_metering_gap_events
       (id, source_ref, channel_ref, event_kind, gap_ended_at,
        created_at)
     VALUES (?, 'test', ?, 'counter_reset_detected', ?, ?)`,
  ).bind(id, channel, at, at).run();
  await gap("g1", "channel-vultr-jp-01-hy2", "2026-12-28T17:00:00.000Z");
  await gap("g2", "channel-vultr-jp-01-tuic", "2026-12-29T10:00:00.000Z");
  await gap("g3", "channel-other-hy2", "2026-12-29T10:00:00.000Z");
  await gap("g4", "channel-vultr-jp-01-hy2", "2026-12-30T02:00:00.000Z");
  // New-credential initialization on Beijing 2026-12-29 is a
  // trace row, not a gap: the count stays 2.
  await db.prepare(
    `INSERT INTO platform_metering_gap_events
       (id, source_ref, channel_ref, event_kind, gap_ended_at,
        created_at)
     VALUES ('g5', 'test', 'channel-vultr-jp-01-hy2',
             'cursor_initialized', '2026-12-29T11:00:00.000Z',
             '2026-12-29T11:00:00.000Z')`).run();

  for (const who of ["ops", "node"]) {
    const res = await healthGet(db, who);
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.ok(health.lights.payment);
    const recon = health.meteringReconciliation;
    assert.equal(recon.schemaVersion,
      "admin-metering-reconciliation/v1");
    assert.equal(recon.generatedAt, health.generatedAt);
    assert.equal(recon.window_days, 14);
    const jp = recon.nodes.find((n) => n.nodeRef === "node-vultr-jp-01");
    assert.equal(jp.nodeLabel, "日本东京节点");
    assert.equal(jp.status, "collected");
    // Newest first.
    assert.deepEqual(jp.days.map((d) => d.beijing_day), [
      "2026-12-30", "2026-12-29", "2026-12-28",
      "2026-12-27", "2026-12-26",
    ]);
    const d30 = jp.days[0];
    assert.equal(d30.user_traffic_gb, 40);
    assert.equal(d30.user_upload_gb, 10);
    assert.equal(d30.user_download_gb, 30);
    assert.equal(d30.nic_rx_gb, 55);
    assert.equal(d30.nic_tx_gb, 45);
    assert.equal(d30.nic_total_gb, 100);
    assert.equal(d30.user_to_nic_ratio, 0.412);
    assert.equal(d30.verdict, "ok");
    assert.equal(d30.source_verdict, "ok");
    assert.equal(d30.gap_event_count, 1);
    assert.equal(d30.user_sample_rows, 7);
    assert.equal(jp.days[1].gap_event_count, 2);
    assert.equal(jp.days[2].gap_event_count, 0);
    const warn = jp.days[3];
    assert.equal(warn.verdict, "warn");
    assert.equal(warn.source_verdict, "insufficient_data");
    assert.equal(warn.user_to_nic_ratio, null);
    const bad = jp.days[4];
    assert.equal(bad.verdict, "bad");
    assert.equal(bad.source_verdict, "anomaly");
    // Known node without rows: honest not_collected, empty days.
    const other = recon.nodes.find(
      (n) => n.nodeRef !== "node-vultr-jp-01");
    assert.equal(other.status, "not_collected");
    assert.deepEqual(other.days, []);
  }
  // Same gate: plain admin gets neither lights nor detail.
  const denied = await healthGet(db, "plain");
  assert.equal(denied.status, 403);
  assert.equal("meteringReconciliation" in await denied.json(), false);
});

test("pre-0043 / broken source: not_collected, lights stay", async (t) => {
  const db = await routeDb(t); // no reconciliation/gap tables
  const res = await healthGet(db, "ops");
  assert.equal(res.status, 200);
  const health = await res.json();
  assert.ok(health.lights.payment);
  assert.ok(health.meteringReconciliation.nodes.length >= 1);
  for (const node of health.meteringReconciliation.nodes) {
    assert.equal(node.status, "not_collected");
    assert.deepEqual(node.days, []);
  }
  const projection = await meteringReconciliationProjection(
    { prepare() { throw new Error("down"); } },
    "2026-12-31T00:00:00.000Z");
  assert.equal(projection.schemaVersion,
    "admin-metering-reconciliation/v1");
  assert.ok(projection.nodes
    .every((n) => n.status === "not_collected"));
});

test("gap table absent: gap_event_count null, not fabricated 0",
  async (t) => {
    const db = await routeDb(t);
    await db.prepare(
      `CREATE TABLE platform_metering_daily_reconciliation (
         beijing_day TEXT, node_ref TEXT, user_upload_bytes INTEGER,
         user_download_bytes INTEGER, user_sample_rows INTEGER,
         nic_rx_bytes INTEGER, nic_tx_bytes INTEGER,
         protocol_json TEXT, user_to_nic_ratio REAL, verdict TEXT,
         created_at TEXT, updated_at TEXT)`).run();
    await insertDay(db, { day: "2026-12-30", ratio: 0.412 });
    const projection = await meteringReconciliationProjection(
      db, "2026-12-31T00:00:00.000Z");
    const jp = projection.nodes
      .find((n) => n.nodeRef === "node-vultr-jp-01");
    assert.equal(jp.status, "collected");
    assert.equal(jp.days[0].gap_event_count, null);
  });

test("window caps at latest 14 days per node", async (t) => {
  const db = await routeDb(t, {
    migrations: ["0043_metering_health.sql"],
  });
  for (let d = 1; d <= 20; d += 1) {
    await insertDay(db, {
      day: `2026-12-${String(d).padStart(2, "0")}`,
    });
  }
  const projection = await meteringReconciliationProjection(
    db, "2026-12-31T00:00:00.000Z");
  const jp = projection.nodes
    .find((n) => n.nodeRef === "node-vultr-jp-01");
  assert.equal(jp.days.length, 14);
  assert.equal(jp.days[0].beijing_day, "2026-12-20");
  assert.equal(jp.days.at(-1).beijing_day, "2026-12-07");
});
