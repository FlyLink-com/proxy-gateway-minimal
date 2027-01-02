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
  beijingDayWindow, buildNicProtocolSplit, evaluateMeteringHealth,
  evaluateSampleFreshness, reconciliationCoverage,
  reconciliationVerdict,
} from "../src/metering-health.mjs";
import { formatOpsAlertText } from "../src/ops-alerts.mjs";

globalThis.crypto ??= webcrypto;
const NODE = "node-vultr-jp-01";
const HY2 = "channel-vultr-jp-01-hy2";
const TUIC = "channel-vultr-jp-01-tuic";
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
// Full-day NIC coverage: 400 zero-byte minute-ish samples
// spanning ~24h from the Beijing day start (UTC), so the day
// clears the reconciliation coverage thresholds (a single
// noon sample is a half-covered day and freezes judgement).
async function nicFullDayCoverage(db, dayStartIso, tag) {
  const at = "strftime('%Y-%m-%dT%H:%M:%S.000Z', ?,"
    + " printf('+%d seconds', n * 216))";
  await db.prepare(
    `WITH RECURSIVE seq(n) AS (
       SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 399)
     INSERT INTO platform_node_traffic_samples
       (id, sample_digest, node_ref, counter_kind, counter_key,
        interval_started_at, interval_ended_at, observed_at,
        rx_delta_bytes, tx_delta_bytes, source_ref, created_at)
     SELECT ? || n, ? || n, ?, 'nic', 'eth0',
       ${at}, ${at}, ${at}, 0, 0, 'coverage', ${at}
     FROM seq`,
  ).bind(`cov-${tag}-`, `covd-${tag}-`, NODE,
    dayStartIso, dayStartIso, dayStartIso, dayStartIso).run();
}
async function protocolSample(db, channel, atIso, rx, tx) {
  seq += 1;
  await db.prepare(
    `INSERT INTO platform_node_traffic_samples
       (id, sample_digest, node_ref, counter_kind, counter_key,
        channel_ref, traffic_class, interval_started_at,
        interval_ended_at, observed_at, rx_delta_bytes,
        tx_delta_bytes, source_ref, created_at)
     VALUES (?, ?, ?, 'protocol', ?, ?, 'protocol', ?, ?, ?, ?, ?, 'test', ?)`,
  ).bind(`p${seq}`, `pd${seq}`, NODE, channel, channel,
    atIso, atIso, atIso, rx, tx, atIso).run();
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

test("pre-0043 freshness still runs, gap/recon skip", async (t) => {
  const { db } = await setup(t, { with0043: false });
  await heartbeat(db, "user:hy2", iso(NOW.getTime() - 60_000));
  await userSample(db, HY2, iso(NOW.getTime() - 2 * 3600_000), 100, 900);
  await nicSample(db, iso(NOW.getTime() - 5 * 60_000), 3_000_000, 3_000_000);
  const result = await evaluateMeteringHealth({ db, now: NOW });
  assert.deepEqual(result.skippedParts, ["gap", "reconciliation"]);
  assert.ok(result.desired.includes(`metering_sample_stale:${NODE}`));
});

test("sample stale fires P1, recovery resolves", async (t) => {
  const { db } = await setup(t);
  await heartbeat(db, "user:hy2", iso(NOW.getTime() - 60_000));
  await userSample(db, HY2, iso(NOW.getTime() - 2 * 3600_000), 100, 900);
  await nicSample(db, iso(NOW.getTime() - 5 * 60_000), 3_000_000, 3_000_000);
  const result = await evaluateMeteringHealth({ db, now: NOW });
  // No protocol counters: one node-level P1, not per-channel.
  assert.ok(result.desired.includes(`metering_sample_stale:${NODE}`));
  assert.equal(result.desired.filter(
    (k) => k.startsWith("metering_sample_stale")).length, 1);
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
  await nicFullDayCoverage(db, "2026-12-29T16:00:00.000Z", "d30");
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

test("no protocol counters: quiet protocol does not false-fire", async (t) => {
  const { db } = await setup(t);
  for (const key of ["user:hy2", "user:tuic", "user:vless"]) {
    await heartbeat(db, key, iso(NOW.getTime() - 60_000));
  }
  // HY2 carries all traffic and samples fresh; TUIC/VLESS quiet
  // (stale/no samples). NIC total is large, but without protocol
  // counters it cannot be attributed to the quiet protocols.
  await userSample(db, HY2, iso(NOW.getTime() - 60_000), 100, 900);
  await userSample(db, TUIC, iso(NOW.getTime() - 5 * 3600_000), 100, 900);
  await nicSample(db, iso(NOW.getTime() - 5 * 60_000), 50_000_000, 50_000_000);
  let result = await evaluateMeteringHealth({ db, now: NOW });
  assert.equal(result.desired.some(
    (k) => k.startsWith("metering_sample_stale")), false);
  // Now every channel stale with NIC traffic: one node-level P1.
  await db.prepare(
    "DELETE FROM platform_usage_samples WHERE channel_ref = ?",
  ).bind(HY2).run();
  await userSample(db, HY2, iso(NOW.getTime() - 2 * 3600_000), 100, 900);
  result = await evaluateMeteringHealth({ db, now: NOW });
  assert.deepEqual(result.desired.filter(
    (k) => k.startsWith("metering_sample_stale")),
  [`metering_sample_stale:${NODE}`]);
  const alert = (await openAlerts(db))
    .find((a) => a.kind === "metering_sample_stale");
  assert.equal(alert.severity, "P1");
  assert.match(formatOpsAlertText(alert, {}), /各协议用户账样本均已超过/);
});

test("protocol counters judge each channel on its own traffic", async (t) => {
  const { db } = await setup(t);
  for (const key of ["user:hy2", "user:tuic", "user:vless"]) {
    await heartbeat(db, key, iso(NOW.getTime() - 60_000));
  }
  await userSample(db, HY2, iso(NOW.getTime() - 60_000), 100, 900);
  await userSample(db, TUIC, iso(NOW.getTime() - 2 * 3600_000), 100, 900);
  // TUIC protocol counter shows traffic, VLESS quiet, HY2 fresh.
  await protocolSample(db, TUIC, iso(NOW.getTime() - 5 * 60_000),
    3_000_000, 3_000_000);
  await nicSample(db, iso(NOW.getTime() - 5 * 60_000), 50_000_000, 50_000_000);
  const result = await evaluateMeteringHealth({ db, now: NOW });
  assert.deepEqual(result.desired.filter(
    (k) => k.startsWith("metering_sample_stale")),
  [`metering_sample_stale:${TUIC}`]);
});

test("gap alert keyed by event day across midnight", async (t) => {
  const { db } = await setup(t);
  seq += 1;
  // Event created Beijing 2026-12-30 23:30 (= 15:30Z).
  await db.prepare(
    `INSERT INTO platform_metering_gap_events
       (id, source_ref, channel_ref, event_kind, gap_started_at,
        gap_ended_at, gap_minutes, created_at)
     VALUES (?, 'test', ?, 'counter_reset_detected', ?, ?, 60, ?)`,
  ).bind(`gap${seq}`, HY2, "2026-12-30T14:30:00.000Z",
    "2026-12-30T15:30:00.000Z", "2026-12-30T15:30:00.000Z").run();
  // Evaluated Beijing 2026-12-31 00:30 and again 04:30 (inside the
  // 6h lookback): same key, no duplicate under the new day. By 15:00
  // the lookback has passed and the alert auto-resolves.
  for (const now of [new Date("2026-12-30T16:30:00.000Z"),
    new Date("2026-12-30T20:30:00.000Z")]) {
    const result = await evaluateMeteringHealth({ db, now });
    assert.deepEqual(result.desired.filter(
      (k) => k.startsWith("metering_gap")),
    [`metering_gap:${HY2}:2026-12-30`]);
  }
  // Before the lookback expires the two cross-midnight evaluations
  // produced exactly ONE open alert row (same event-day key, no
  // duplicate under the new day).
  const gapAlerts = (await openAlerts(db))
    .filter((a) => a.kind === "metering_gap");
  assert.equal(gapAlerts.length, 1);
  // At 15:00 the 6h lookback has passed: the gap is no longer
  // desired and reconcile auto-resolves the open alert, so the
  // open count is 0 (not 1) after this evaluation.
  const later = await evaluateMeteringHealth({ db, now: NOW });
  assert.deepEqual(later.desired.filter(
    (k) => k.startsWith("metering_gap")), []);
  const openAfterLater = (await openAlerts(db))
    .filter((a) => a.kind === "metering_gap");
  assert.equal(openAfterLater.length, 0);
});

test("reconciliation backfills missing days after a stall", async (t) => {
  const { db } = await setup(t);
  // Beijing 2026-12-28 noon anomaly; evaluator was down since.
  const dec28Noon = "2026-12-28T04:00:00.000Z";
  await nicSample(db, dec28Noon, 250_000_000, 250_000_000);
  await nicFullDayCoverage(db, "2026-12-27T16:00:00.000Z", "d28");
  await userSample(db, HY2, dec28Noon, 1_000_000, 4_000_000);
  const result = await evaluateMeteringHealth({ db, now: NOW });
  const row = await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day = '2026-12-28' AND node_ref = ?`,
  ).bind(NODE).first();
  assert.equal(row.verdict, "anomaly");
  assert.ok(result.desired.includes(
    `metering_reconciliation:${NODE}:2026-12-28`));
  // Whole backfill window persisted for the node (7 days).
  const { results } = await db.prepare(
    `SELECT beijing_day FROM platform_metering_daily_reconciliation
      WHERE node_ref = ? ORDER BY beijing_day`,
  ).bind(NODE).all();
  assert.equal(results.length, 7);
  assert.equal(results[0].beijing_day, "2026-12-24");
  assert.equal(results.at(-1).beijing_day, "2026-12-30");
});

// Regression (2026-12-31 acceptance): production runs this
// evaluator behind createEpochFencedD1Global, whose read path
// only accepts plain SELECT. The multiplier column probe used
// PRAGMA table_info, which the adapter rejects -- caught and
// read as "pre-0045", so reconciliation persisted with every
// multiplier column NULL. The probe is now
// SELECT name FROM pragma_table_info(...). This test runs the
// whole evaluator through the fenced adapter exactly like the
// scheduled tick and asserts the multiplier actually lands.
test("fenced db: multiplier probe survives epoch fence, lands",
  async (t) => {
    const { db } = await setup(t);
    await applyMigration(db, "0045_cost_multiplier.sql");
    // Global authority domain (0020) applied fixture-style:
    // paragraph split keeps trigger bodies intact.
    const sql0020 = await readFile(new URL(
      "../migrations/0020_writer_authority_global_slice.sql",
      import.meta.url), "utf8");
    for (const group of sql0020.replace(/^--.*$/gm, "").trim()
      .split(/\n[ \t]*\n+/)) {
      const statements = group.startsWith("CREATE TABLE")
        ? group.split(/;\s*(?=INSERT)/) : [group];
      for (const statement of statements) {
        if (statement.trim()) await db.prepare(statement.trim()).run();
      }
    }
    await db.prepare(
      `INSERT INTO platform_writer_authority_global
         (singleton, authority, phase, epoch, changed_at, receipt_ref)
       VALUES (1, 'BWH', 'FROZEN', 20, ?, 'synth-freeze-20')`,
    ).bind(iso(NOW.getTime())).run();
    await db.prepare(
      `UPDATE platform_writer_authority_global
          SET phase = 'D1_ACTIVE', authority = 'D1', epoch = 21
        WHERE singleton = 1`).run();
    // Yesterday (Beijing 2026-12-30): user 60.1GB, NIC tx
    // 89.9GB (observed 1.4958, a green day at the 1.50 anchor;
    // scenario re-based with the 2027-01-01 anchor raise).
    const at = "2026-12-30T04:00:00.000Z";
    await userSample(db, HY2, at, 20_100_000_000, 40_000_000_000);
    await nicSample(db, at, 78_000_000_000, 89_900_000_000);
    await nicFullDayCoverage(db, "2026-12-29T16:00:00.000Z", "fenced");
    const { createEpochFencedD1Global } = await import(
      "../src/epoch-fenced-d1.mjs");
    const result = await evaluateMeteringHealth({
      db: createEpochFencedD1Global(db, 21), now: NOW,
    });
    assert.equal(result.skippedParts.includes("multiplier"), false);
    const row = await db.prepare(
      `SELECT * FROM platform_metering_daily_reconciliation
        WHERE beijing_day = '2026-12-30' AND node_ref = ?`,
    ).bind(NODE).first();
    assert.equal(row.multiplier_status, "green");
    assert.equal(row.cost_multiplier_target, 1.5);
    assert.ok(Math.abs(row.cost_multiplier_observed - 1.4958) < 0.001);
    assert.ok(row.cost_multiplier_control != null);
    assert.equal(row.cumulative_gap_bytes, -250_000_000);
  });

test("multiplier probe failure skips only multiplier", async (t) => {
  const { db } = await setup(t);
  await applyMigration(db, "0045_cost_multiplier.sql");
  const at = "2026-12-30T04:00:00.000Z";
  await userSample(db, HY2, at, 20_100_000_000, 40_000_000_000);
  await nicSample(db, at, 78_000_000_000, 71_890_000_000);
  await nicFullDayCoverage(db, "2026-12-29T16:00:00.000Z", "probe");
  seq += 1;
  await db.prepare(
    `INSERT INTO platform_metering_gap_events
       (id, source_ref, channel_ref, event_kind, gap_started_at,
        gap_ended_at, gap_minutes, created_at)
     VALUES (?, 'test', ?, 'counter_reset_detected', ?, ?, 60, ?)`,
  ).bind(`gap${seq}`, HY2, iso(NOW.getTime() - 3600_000),
    iso(NOW.getTime() - 1800_000), iso(NOW.getTime() - 1800_000)).run();
  // Only the reconciliation column probe fails; everything else
  // (gap, reconciliation, alert reconcile) must still run. The
  // probe governs both the multiplier columns and the 0056
  // split column, so both sub-parts surface as skipped.
  const flaky = {
    prepare(sql) {
      if (sql.includes("pragma_table_info")
          && sql.includes("daily_reconciliation")) {
        throw new Error("probe down");
      }
      return db.prepare(sql);
    },
    batch: (statements) => db.batch(statements),
  };
  const result = await evaluateMeteringHealth({ db: flaky, now: NOW });
  assert.deepEqual(result.skippedParts, ["multiplier", "nic_protocol"]);
  assert.ok(result.desired.includes(`metering_gap:${HY2}:2026-12-31`));
  const row = await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day = '2026-12-30' AND node_ref = ?`,
  ).bind(NODE).first();
  assert.equal(row.verdict, "ok");
  assert.equal(row.cost_multiplier_control, null);
});

test("batch counter reset aggregates to one alert; init never alerts",
  async (t) => {
    const { db } = await setup(t);
    // One collector restart resets 11 credential counters in the
    // same batch (Japan VLESS shape); 3 new credentials
    // initialize on the same channel and 1 on another channel.
    const atIso = iso(NOW.getTime() - 3600_000);
    for (let i = 0; i < 11; i += 1) {
      await db.prepare(
        `INSERT INTO platform_metering_gap_events
           (id, source_ref, channel_ref, credential_digest, event_kind,
            gap_started_at, gap_ended_at, gap_minutes,
            waived_upload_bytes, waived_download_bytes, created_at)
         VALUES (?, 'test', ?, ?, 'counter_reset_detected', ?, ?, 2,
                 1000000, 2000000, ?)`,
      ).bind(`reset${i}`, HY2, `cred-digest-${i}`,
        iso(NOW.getTime() - 3720_000), atIso, atIso).run();
    }
    for (let i = 0; i < 3; i += 1) {
      await db.prepare(
        `INSERT INTO platform_metering_gap_events
           (id, source_ref, channel_ref, credential_digest, event_kind,
            gap_ended_at, created_at)
         VALUES (?, 'test', ?, ?, 'cursor_initialized', ?, ?)`,
      ).bind(`init${i}`, HY2, `new-cred-${i}`, atIso, atIso).run();
    }
    await db.prepare(
      `INSERT INTO platform_metering_gap_events
         (id, source_ref, channel_ref, credential_digest, event_kind,
          gap_ended_at, created_at)
       VALUES ('init-tuic', 'test', ?, 'new-cred-x',
               'cursor_initialized', ?, ?)`,
    ).bind(TUIC, atIso, atIso).run();
    const result = await evaluateMeteringHealth({ db, now: NOW });
    // Exactly one aggregated gap alert, for the reset channel
    // only; initialization rows are trace only.
    assert.deepEqual(result.desired.filter(
      (k) => k.startsWith("metering_gap")),
    [`metering_gap:${HY2}:2026-12-31`]);
    const gapAlerts = (await openAlerts(db))
      .filter((a) => a.kind === "metering_gap");
    assert.equal(gapAlerts.length, 1);
    const payload = JSON.parse(gapAlerts[0].payload_json);
    assert.equal(payload.events, 11);
    assert.equal(payload.affectedCredentials, 11);
    assert.deepEqual(payload.kinds, { counter_reset_detected: 11 });
    assert.equal(payload.waivedUploadBytes, 11_000_000);
    assert.equal(payload.waivedDownloadBytes, 22_000_000);
    assert.equal(payload.waivedUnknownEvents, 0);
    const text = formatOpsAlertText(gapAlerts[0], {});
    assert.match(text, /涉及 11 个用户凭据/);
    assert.match(text, /豁免流量估算约 33\.0 MB/);
  });

test("first half day freezes insufficient_sample, full day judges",
  async (t) => {
    const { db } = await setup(t);
    await applyMigration(db, "0045_cost_multiplier.sql");
    await applyMigration(db, "0048_metering_alert_fix.sql");
    // Beijing 2026-12-28, node joined at noon: half-day NIC
    // coverage (200 samples over ~12h), observed multiplier
    // 1.329 -- the shape that used to judge red on day one.
    const halfAt = "strftime('%Y-%m-%dT%H:%M:%S.000Z',"
      + " '2026-12-28T04:00:00.000Z', printf('+%d seconds', n * 216))";
    await db.prepare(
      `WITH RECURSIVE seq(n) AS (
         SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 199)
       INSERT INTO platform_node_traffic_samples
         (id, sample_digest, node_ref, counter_kind, counter_key,
          interval_started_at, interval_ended_at, observed_at,
          rx_delta_bytes, tx_delta_bytes, source_ref, created_at)
       SELECT 'half' || n, 'halfd' || n, ?, 'nic', 'eth0',
         ${halfAt}, ${halfAt}, ${halfAt}, 0, 0, 'coverage', ${halfAt}
       FROM seq`,
    ).bind(NODE).run();
    await nicSample(db, "2026-12-28T04:00:00.000Z",
      13_000_000_000, 13_290_000_000);
    await userSample(db, HY2, "2026-12-28T04:00:00.000Z",
      4_000_000_000, 6_000_000_000);
    // Beijing 2026-12-29, first full day: observed 1.540
    // (yellow at the 1.50 anchor; re-based with the raise).
    await nicFullDayCoverage(db, "2026-12-28T16:00:00.000Z", "d29");
    await nicSample(db, "2026-12-29T04:00:00.000Z",
      55_000_000_000, 61_600_000_000);
    await userSample(db, HY2, "2026-12-29T04:00:00.000Z",
      16_000_000_000, 24_000_000_000);
    const result = await evaluateMeteringHealth({ db, now: NOW });
    const first = await db.prepare(
      `SELECT * FROM platform_metering_daily_reconciliation
        WHERE beijing_day = '2026-12-28' AND node_ref = ?`,
    ).bind(NODE).first();
    assert.equal(first.verdict, "insufficient_data");
    assert.equal(first.multiplier_status, "insufficient_sample");
    assert.equal(first.coverage_nic_sample_rows, 201);
    assert.ok(first.coverage_span_minutes < 18 * 60);
    // Control untouched by the partial day (still the seeded
    // anchor); observed still kept as a measured fact.
    assert.equal(first.cost_multiplier_control, 1.5);
    assert.ok(Math.abs(first.cost_multiplier_observed - 1.329) < 0.001);
    assert.equal(result.desired.some(
      (k) => k.includes("2026-12-28")), false);
    const full = await db.prepare(
      `SELECT * FROM platform_metering_daily_reconciliation
        WHERE beijing_day = '2026-12-29' AND node_ref = ?`,
    ).bind(NODE).first();
    assert.equal(full.verdict, "ok");
    // Smoothed window excludes the partial first day, so the
    // full day judges on its own 1.540 (yellow), not red.
    assert.equal(full.multiplier_status, "yellow");
    assert.ok(full.coverage_span_minutes >= 18 * 60);
  });

test("pure coverage thresholds: half day insufficient, full day ok", () => {
  const half = reconciliationCoverage({
    nicSampleRows: 720,
    firstNicSampleAt: "2026-12-28T04:00:00.000Z",
    lastNicSampleAt: "2026-12-28T16:00:00.000Z",
  });
  assert.equal(half.sufficient, false);
  assert.equal(half.spanMinutes, 720);
  const full = reconciliationCoverage({
    nicSampleRows: 1440,
    firstNicSampleAt: "2026-12-28T16:00:00.000Z",
    lastNicSampleAt: "2026-12-29T15:59:00.000Z",
  });
  assert.equal(full.sufficient, true);
  // Two stray samples spanning a day are not coverage.
  assert.equal(reconciliationCoverage({
    nicSampleRows: 2,
    firstNicSampleAt: "2026-12-28T16:00:00.000Z",
    lastNicSampleAt: "2026-12-29T15:59:00.000Z",
  }).sufficient, false);
  // Insufficient coverage keeps the ratio fact, freezes verdict.
  const frozen = reconciliationVerdict({
    userBytes: 10_000_000_000, nicBytes: 26_290_000_000,
    coverageSufficient: false,
  });
  assert.equal(frozen.verdict, "insufficient_data");
  assert.ok(frozen.ratio > 0.38 && frozen.ratio < 0.39);
});

test("nic protocol split shape: every channel present, zeros honest", () => {
  const split = buildNicProtocolSplit(
    [HY2, TUIC, "channel-vultr-jp-01-vless-reality-tcp"],
    [{ channel_ref: HY2, rx: 5, tx: 6, sample_rows: 3 }]);
  assert.deepEqual(split, {
    hy2: { rx_bytes: 5, tx_bytes: 6, sample_rows: 3 },
    tuic: { rx_bytes: 0, tx_bytes: 0, sample_rows: 0 },
    vless: { rx_bytes: 0, tx_bytes: 0, sample_rows: 0 },
  });
});

test("0056 split persists per-protocol sums; judgement unchanged", async (t) => {
  const seedDay = async (db, { withProtocol }) => {
    const yesterdayNoon = "2026-12-30T04:00:00.000Z"; // Beijing 12:00
    await nicSample(db, yesterdayNoon, 250_000_000, 250_000_000);
    await nicFullDayCoverage(db, "2026-12-29T16:00:00.000Z",
      withProtocol ? "sp1" : "sp0");
    await userSample(db, HY2, yesterdayNoon, 1_000_000, 4_000_000);
    if (withProtocol) {
      await protocolSample(db, HY2, yesterdayNoon,
        100_000_000, 300_000_000);
      await protocolSample(db, HY2, "2026-12-30T05:00:00.000Z",
        50_000_000, 150_000_000);
      await protocolSample(db, TUIC, yesterdayNoon,
        40_000_000, 60_000_000);
      await protocolSample(db,
        "channel-vultr-jp-01-vless-reality-tcp", yesterdayNoon,
        200_000_000, 500_000_000);
    }
  };
  const readRow = (db) => db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day = '2026-12-30' AND node_ref = ?`,
  ).bind(NODE).first();

  const withSplit = await setup(t);
  await applyMigration(withSplit.db, "0056_nic_protocol_split.sql");
  await seedDay(withSplit.db, { withProtocol: true });
  const result = await evaluateMeteringHealth({
    db: withSplit.db, now: NOW });
  assert.equal(result.skippedParts.includes("nic_protocol"), false);
  const row = await readRow(withSplit.db);
  assert.deepEqual(JSON.parse(row.nic_protocol_json), {
    hy2: { rx_bytes: 150_000_000, tx_bytes: 450_000_000,
      sample_rows: 2 },
    tuic: { rx_bytes: 40_000_000, tx_bytes: 60_000_000,
      sample_rows: 1 },
    vless: { rx_bytes: 200_000_000, tx_bytes: 500_000_000,
      sample_rows: 1 },
  });
  const tickRow = result.reconciliations.find(
    (r) => r.beijingDay === "2026-12-30" && r.nodeRef === NODE);
  assert.equal(tickRow.nicProtocol.hy2.rx_bytes, 150_000_000);

  // Control: identical day without protocol samples produces
  // the same verdict, ratio and NIC totals -- the split is a
  // bypass, never an input.
  const control = await setup(t);
  await applyMigration(control.db, "0056_nic_protocol_split.sql");
  await seedDay(control.db, { withProtocol: false });
  await evaluateMeteringHealth({ db: control.db, now: NOW });
  const controlRow = await readRow(control.db);
  assert.equal(row.verdict, controlRow.verdict);
  assert.equal(row.user_to_nic_ratio, controlRow.user_to_nic_ratio);
  assert.equal(row.nic_rx_bytes, controlRow.nic_rx_bytes);
  assert.equal(row.nic_tx_bytes, controlRow.nic_tx_bytes);
  assert.deepEqual(JSON.parse(controlRow.nic_protocol_json), {
    hy2: { rx_bytes: 0, tx_bytes: 0, sample_rows: 0 },
    tuic: { rx_bytes: 0, tx_bytes: 0, sample_rows: 0 },
    vless: { rx_bytes: 0, tx_bytes: 0, sample_rows: 0 },
  });
});

test("pre-0056 schema: evaluator skips only the split persist", async (t) => {
  const { db } = await setup(t);
  const yesterdayNoon = "2026-12-30T04:00:00.000Z";
  await nicSample(db, yesterdayNoon, 250_000_000, 250_000_000);
  await nicFullDayCoverage(db, "2026-12-29T16:00:00.000Z", "spx");
  await userSample(db, HY2, yesterdayNoon, 1_000_000, 4_000_000);
  const result = await evaluateMeteringHealth({ db, now: NOW });
  assert.ok(result.skippedParts.includes("nic_protocol"));
  const row = await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day = '2026-12-30' AND node_ref = ?`,
  ).bind(NODE).first();
  assert.equal(row.verdict, "anomaly");
  assert.equal("nic_protocol_json" in row, false);
});
