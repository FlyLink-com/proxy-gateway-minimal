// Dynamic cost multiplier: constant anchor + PI feedback so the
// cumulative gap clears; internal cost only, no user deduction.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import { costMultiplierStep } from "../src/cost-multiplier.mjs";
import { evaluateMeteringHealth } from "../src/metering-health.mjs";

globalThis.crypto ??= webcrypto;
const GB = 1_000_000_000;

test("Yi example: exit 71.89GB user 60.1GB pulls control below anchor", () => {
  const r = costMultiplierStep({
    userBytes: 60.1 * GB, exitBytes: 71.89 * GB,
    windowUserBytes: 60.1 * GB, windowExitBytes: 71.89 * GB,
  });
  assert.ok(Math.abs(r.costMultiplierObserved - 1.196) < 0.001);
  assert.equal(r.costMultiplierTarget, 1.20);
  assert.equal(r.cumulativeGapBytes, -230_000_000);
  assert.ok(Math.abs(r.costMultiplierControl - 1.194) < 0.001);
  assert.equal(r.multiplierStatus, "green");
});

test("integral term clears cumulative gap over time", () => {
  // Actual stays at anchor ratio; starting gap +6GB must shrink
  // accrual error: control above anchor, gap delta negative.
  let control = 1.20; let gap = 6 * GB;
  for (let day = 0; day < 30; day += 1) {
    const r = costMultiplierStep({
      userBytes: 10 * GB, exitBytes: 12 * GB,
      windowUserBytes: 70 * GB, windowExitBytes: 84 * GB,
      previousControl: control, previousGapBytes: gap,
    });
    control = r.costMultiplierControl; gap = r.cumulativeGapBytes;
  }
  assert.ok(Math.abs(gap) < 6 * GB, `gap should shrink, got ${gap}`);
  assert.ok(control >= 1.05 && control <= 1.40);
});

test("slope limit, clamp, bands and freeze", () => {
  const red = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 135 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 135 * GB,
  });
  assert.equal(red.multiplierStatus, "red");
  assert.ok(red.costMultiplierControl <= 1.22); // +0.02/day slope
  const frozen = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 200 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 200 * GB,
    previousControl: 1.19, previousGapBytes: 123,
  });
  assert.equal(frozen.multiplierStatus, "frozen");
  assert.equal(frozen.costMultiplierControl, 1.19);
  assert.equal(frozen.cumulativeGapBytes, 123);
  const small = costMultiplierStep({
    userBytes: 1000, exitBytes: 1200,
    windowUserBytes: 1000, windowExitBytes: 1200,
  });
  assert.equal(small.multiplierStatus, "frozen");
});

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

test("reconciliation persists multiplier and re-tick is idempotent", async (t) => {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "cost-multiplier" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  for (const m of ["0036_node_traffic_metering_slice.sql",
    "0040_ops_alerts_phase1.sql", "0043_metering_health.sql",
    "0045_cost_multiplier.sql"]) await applyMigration(db, m);
  await db.batch([db.prepare(
    `CREATE TABLE platform_usage_samples (
       id TEXT PRIMARY KEY, source_ref TEXT, channel_ref TEXT,
       edge_credential_ref TEXT, account_id TEXT, entitlement_id TEXT,
       request_id TEXT, observed_at TEXT, interval_started_at TEXT,
       interval_ended_at TEXT, upload_bytes INTEGER,
       download_bytes INTEGER, total_bytes INTEGER,
       sample_digest TEXT UNIQUE, created_at TEXT)`)]);
  const at = "2026-12-30T04:00:00.000Z"; // Beijing 12-30 noon
  await db.prepare(
    `INSERT INTO platform_usage_samples
       (id, source_ref, channel_ref, observed_at, upload_bytes,
        download_bytes, total_bytes, sample_digest, created_at)
     VALUES ('u1','test','channel-vultr-jp-01-hy2',?,
             20100000000,40000000000,60100000000,'ud1',?)`,
  ).bind(at, at).run();
  await db.prepare(
    `INSERT INTO platform_node_traffic_samples
       (id, sample_digest, node_ref, counter_kind, counter_key,
        interval_started_at, interval_ended_at, observed_at,
        rx_delta_bytes, tx_delta_bytes, source_ref, created_at)
     VALUES ('n1','nd1','node-vultr-jp-01','nic','eth0',?,?,?,?,?, 'test',?)`,
  ).bind(at, at, at, 78 * GB, 71.89 * GB, at).run();
  const now = new Date("2026-12-31T07:00:00.000Z");
  await evaluateMeteringHealth({ db, now });
  const row1 = await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day='2026-12-30' AND node_ref='node-vultr-jp-01'`,
  ).first();
  assert.equal(row1.multiplier_status, "green");
  assert.equal(row1.cost_multiplier_target, 1.2);
  assert.ok(Math.abs(row1.cost_multiplier_control - 1.194) < 0.002);
  assert.equal(row1.cumulative_gap_bytes, -230_000_000);
  await evaluateMeteringHealth({ db, now });
  const row2 = await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day='2026-12-30' AND node_ref='node-vultr-jp-01'`,
  ).first();
  assert.equal(row2.cumulative_gap_bytes, row1.cumulative_gap_bytes);
  assert.equal(row2.cost_multiplier_control, row1.cost_multiplier_control);
});
