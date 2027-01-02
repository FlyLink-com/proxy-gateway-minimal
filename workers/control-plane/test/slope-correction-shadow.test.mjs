// Slope correction shadow verification (2027-01-01, Yi ruling
// 06:02-06:06 PST; migration 0054): red days write NO correction
// shadow bytes at all, frozen days write correction shadow
// marked unverified (excluded from the difference report's
// verified aggregate and never read by the control law), a
// reconciled day flips its shadow to verified, and a day that
// can never be verified is voided like red. Local Miniflare D1
// only, synthetic rows; no deployment, no production data.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  planSlopeLedgerRow, resolveSlopeBillingConfig,
  slopeBillingReport, verifySlopeCorrectionShadow,
  voidSlopeCorrectionShadow, resetSlopeLedgerTableCache,
  SLOPE_LEDGER_INSERT_SQL_V3, slopeLedgerInsertArgsV3,
  SLOPE_LEDGER_INSERT_SQL_V2, slopeLedgerInsertArgsV2,
} from "../src/slope-billing.mjs";
import { evaluateMeteringHealth } from "../src/metering-health.mjs";

globalThis.crypto ??= webcrypto;
const NODE = "node-vultr-jp-01";
const HY2 = "channel-vultr-jp-01-hy2";
const OBSERVED_AT = "2027-01-01T04:00:00.000Z"; // Beijing 01-01
const LEDGER_DAY = "2027-01-01";

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

const cfg = () => resolveSlopeBillingConfig({
  SLOPE_BILLING_MODE: "enforce", SLOPE_BILLING_ALLOWLIST: "acct-a",
});

// Light fixture: reconciliation control row + slope ledger,
// no metering write path. Control 1.533 on 2026-12-31, so a
// 100 MB + 200 MB sample splits base 150 MB / correction
// 9.9 MB.
async function setup(t, { controlStatus = "frozen",
  verification = true } = {}) {
  resetSlopeLedgerTableCache();
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "slope-correction-shadow" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0043_metering_health.sql");
  await applyMigration(db, "0045_cost_multiplier.sql");
  await applyMigration(db, "0047_slope_billing_shadow.sql");
  await applyMigration(db, "0051_slope_billing_layer_split.sql");
  if (verification) {
    await applyMigration(
      db, "0054_slope_correction_shadow_verification.sql");
  }
  await db.prepare(
    `INSERT INTO platform_metering_daily_reconciliation
       (beijing_day, node_ref, cost_multiplier_observed,
        cost_multiplier_target, cost_multiplier_control,
        cumulative_gap_bytes, gap_delta_bytes, multiplier_status,
        created_at, updated_at)
     VALUES ('2026-12-31', ?, 1.58, 1.50, 1.533, 0, 0, ?,
             '2026-12-31T16:00:00.000Z', '2026-12-31T16:00:00.000Z')`,
  ).bind(NODE, controlStatus).run();
  return { db };
}

async function planAndInsert(db, sampleId) {
  const row = await planSlopeLedgerRow(db, cfg(), {
    sampleId, accountId: "acct-a", entitlementId: "ent-a",
    channelRef: HY2, rawUploadBytes: 100_000_000,
    rawDownloadBytes: 200_000_000, cycleStartedAt: null,
    observedAt: OBSERVED_AT,
  });
  assert.ok(row, "planned row");
  if (row.verificationSplit) {
    await db.prepare(SLOPE_LEDGER_INSERT_SQL_V3)
      .bind(...slopeLedgerInsertArgsV3(row, OBSERVED_AT)).run();
  } else {
    await db.prepare(SLOPE_LEDGER_INSERT_SQL_V2)
      .bind(...slopeLedgerInsertArgsV2(row, OBSERVED_AT)).run();
  }
  return row;
}

async function ledgerRow(db, sampleId) {
  return await db.prepare(
    `SELECT * FROM platform_slope_billing_ledger
      WHERE sample_id = ?`,
  ).bind(sampleId).first();
}

test("red day: base bills, zero correction shadow bytes written",
  async (t) => {
    const { db } = await setup(t, { controlStatus: "red" });
    const planned = await planAndInsert(db, "usage_red1");
    assert.equal(planned.kind, "enforce");
    assert.equal(planned.extraBytes, 150_000_000);
    assert.equal(planned.baseExtraBytes, 150_000_000);
    assert.equal(planned.correctionExtraBytes, 0);
    assert.equal(planned.correctionState, "none");
    const row = await ledgerRow(db, "usage_red1");
    assert.equal(row.extra_bytes, 150_000_000);
    assert.equal(row.correction_extra_bytes, 0);
    assert.equal(row.correction_state, "none");
    // Nowhere in the ledger is there a shadow byte for the day.
    const shadow = await db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(correction_extra_bytes),0)
         AS bytes FROM platform_slope_billing_ledger
        WHERE correction_state = 'shadow'`,
    ).first();
    assert.equal(shadow.n, 0);
    assert.equal(shadow.bytes, 0);
    // The day's only trace is its status event: the
    // reconciliation row still says red, with its observed.
    const recon = await db.prepare(
      `SELECT multiplier_status, cost_multiplier_observed
         FROM platform_metering_daily_reconciliation
        WHERE node_ref = ?`,
    ).bind(NODE).first();
    assert.equal(recon.multiplier_status, "red");
    assert.equal(recon.cost_multiplier_observed, 1.58);
    // And the report shows no shadow for the day either.
    const report = await slopeBillingReport(db, {
      config: cfg(), generatedAt: "2027-01-02T00:00:00.000Z",
    });
    assert.equal(report.totals.enforce.correction_shadow_gb, 0);
    assert.equal(
      report.totals.enforce.correction_shadow_unverified_gb, 0);
  });

test("frozen day: shadow recorded unverified, out of the"
  + " verified aggregate", async (t) => {
    const { db } = await setup(t, { controlStatus: "frozen" });
    const planned = await planAndInsert(db, "usage_frz1");
    assert.equal(planned.kind, "enforce");
    assert.equal(planned.extraBytes, 150_000_000);
    assert.equal(planned.correctionExtraBytes, 9_900_000);
    assert.equal(planned.correctionState, "shadow");
    assert.equal(planned.correctionVerification, "unverified");
    const row = await ledgerRow(db, "usage_frz1");
    assert.equal(row.correction_state, "shadow");
    assert.equal(row.correction_verification, "unverified");
    assert.equal(row.correction_extra_bytes, 9_900_000);
    const report = await slopeBillingReport(db, {
      config: cfg(), generatedAt: "2027-01-02T00:00:00.000Z",
    });
    assert.equal(report.shadow_verification, true);
    // Verified aggregate excludes the unverified bytes; the
    // unverified bucket carries them; enforce extra is the
    // base layer only, exactly as before the ruling.
    assert.equal(report.totals.enforce.correction_shadow_gb, 0);
    assert.ok(Math.abs(
      report.totals.enforce.correction_shadow_unverified_gb
        - 0.0099) < 1e-9);
    assert.equal(report.totals.enforce.extra_gb, 0.15);
  });

test("verify flip: frozen shadow enters the verified aggregate",
  async (t) => {
    const { db } = await setup(t, { controlStatus: "frozen" });
    await planAndInsert(db, "usage_frz2");
    const flipped = await verifySlopeCorrectionShadow(db, {
      nodeRef: NODE, beijingDay: LEDGER_DAY,
    });
    assert.equal(flipped, 1);
    const row = await ledgerRow(db, "usage_frz2");
    assert.equal(row.correction_verification, "verified");
    assert.equal(row.correction_extra_bytes, 9_900_000);
    const report = await slopeBillingReport(db, {
      config: cfg(), generatedAt: "2027-01-02T00:00:00.000Z",
    });
    assert.ok(Math.abs(
      report.totals.enforce.correction_shadow_gb - 0.0099) < 1e-9);
    assert.equal(
      report.totals.enforce.correction_shadow_unverified_gb, 0);
    // Idempotent: a second flip finds nothing unverified.
    assert.equal(await verifySlopeCorrectionShadow(db, {
      nodeRef: NODE, beijingDay: LEDGER_DAY,
    }), 0);
  });

test("void: shadow bytes zeroed, row kept, status event remains",
  async (t) => {
    const { db } = await setup(t, { controlStatus: "frozen" });
    await planAndInsert(db, "usage_frz3");
    const voided = await voidSlopeCorrectionShadow(db, {
      nodeRef: NODE, beijingDay: LEDGER_DAY,
    });
    assert.equal(voided, 1);
    const row = await ledgerRow(db, "usage_frz3");
    assert.ok(row, "ledger row kept, not deleted");
    assert.equal(row.correction_verification, "void");
    assert.equal(row.correction_extra_bytes, 0);
    // The base-layer billing on the row is untouched.
    assert.equal(row.extra_bytes, 150_000_000);
    const report = await slopeBillingReport(db, {
      config: cfg(), generatedAt: "2027-01-02T00:00:00.000Z",
    });
    assert.equal(report.totals.enforce.correction_shadow_gb, 0);
    assert.equal(
      report.totals.enforce.correction_shadow_unverified_gb, 0);
    // Only the status event remains: the reconciliation row.
    const recon = await db.prepare(
      `SELECT multiplier_status FROM
         platform_metering_daily_reconciliation WHERE node_ref = ?`,
    ).bind(NODE).first();
    assert.equal(recon.multiplier_status, "frozen");
  });

test("pre-0054 ledger: frozen degrades to plain verified shadow,"
  + " red still writes none", async (t) => {
    const { db } = await setup(t, {
      controlStatus: "frozen", verification: false,
    });
    const planned = await planAndInsert(db, "usage_frz4");
    assert.equal(planned.verificationSplit, false);
    assert.equal(planned.correctionState, "shadow");
    const report = await slopeBillingReport(db, {
      config: cfg(), generatedAt: "2027-01-02T00:00:00.000Z",
    });
    assert.equal(report.shadow_verification, false);
    assert.ok(Math.abs(
      report.totals.enforce.correction_shadow_gb - 0.0099) < 1e-9);
    assert.equal(
      report.totals.enforce.correction_shadow_unverified_gb, null);
    // Flip helpers are no-ops without the column.
    assert.equal(await verifySlopeCorrectionShadow(db, {
      nodeRef: NODE, beijingDay: LEDGER_DAY,
    }), 0);
  });

// ---- Evaluator-level: the control law never reads the ledger --

const NOW = new Date("2026-12-31T07:00:00.000Z");
const GB = 1_000_000_000;
let seq = 0;

async function meteringSetup(t) {
  resetSlopeLedgerTableCache();
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "slope-correction-eval" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  await applyMigration(db, "0043_metering_health.sql");
  await applyMigration(db, "0045_cost_multiplier.sql");
  await applyMigration(db, "0047_slope_billing_shadow.sql");
  await applyMigration(db, "0048_metering_alert_fix.sql");
  await applyMigration(db, "0051_slope_billing_layer_split.sql");
  await applyMigration(
    db, "0054_slope_correction_shadow_verification.sql");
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
async function nicSample(db, atIso, rx, tx) {
  seq += 1;
  await db.prepare(
    `INSERT INTO platform_node_traffic_samples
       (id, sample_digest, node_ref, counter_kind, counter_key,
        interval_started_at, interval_ended_at, observed_at,
        rx_delta_bytes, tx_delta_bytes, source_ref, created_at)
     VALUES (?, ?, ?, 'nic', 'eth0', ?, ?, ?, ?, ?, 'test', ?)`,
  ).bind(`nic${seq}`, `d${seq}`, NODE, atIso, atIso, atIso,
    rx, tx, atIso).run();
}
async function userSample(db, atIso, up, down) {
  seq += 1;
  await db.prepare(
    `INSERT INTO platform_usage_samples
       (id, source_ref, channel_ref, observed_at, upload_bytes,
        download_bytes, total_bytes, sample_digest, created_at)
     VALUES (?, 'test', ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(`u${seq}`, HY2, atIso, up, down, up + down,
    `ud${seq}`, atIso).run();
}
async function gapEvent(db, atIso) {
  seq += 1;
  await db.prepare(
    `INSERT INTO platform_metering_gap_events
       (id, source_ref, channel_ref, event_kind, gap_started_at,
        gap_ended_at, gap_minutes, created_at)
     VALUES (?, 'test', ?, 'counter_reset_detected', ?, ?, 240, ?)`,
  ).bind(`gap${seq}`, HY2, atIso, atIso, atIso).run();
}
async function insertUnverifiedRow(db, sampleId, observedAt) {
  await db.prepare(
    `INSERT INTO platform_slope_billing_ledger
       (id, sample_id, account_id, entitlement_id, channel_ref,
        node_ref, kind, raw_upload_bytes, raw_download_bytes,
        raw_total_bytes, multiplier, multiplier_source,
        billed_total_bytes, extra_bytes, base_extra_bytes,
        correction_extra_bytes, correction_state,
        correction_verification, cycle_started_at, observed_at,
        created_at)
     VALUES (?, ?, 'acct-a', 'ent-a', ?, ?, 'enforce',
             100000000, 200000000, 300000000, 1.533, 'control',
             450000000, 150000000, 150000000, 9900000, 'shadow',
             'unverified', NULL, ?, ?)`,
  ).bind(`slope_${sampleId}`, sampleId, HY2, NODE,
    observedAt, observedAt).run();
}
async function reconRow(db, day) {
  return await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day = ? AND node_ref = ?`,
  ).bind(day, NODE).first();
}

test("control law contrast: ledger verification state never"
  + " feeds cumulative gap D", async (t) => {
  const { db } = await meteringSetup(t);
  // 2026-12-30: gap-event day (observed 1.35), frozen.
  await nicFullDayCoverage(db, "2026-12-29T16:00:00.000Z", "d30");
  await nicSample(db, "2026-12-30T04:00:00.000Z",
    85 * GB, 81_135_000_000);
  await userSample(db, "2026-12-30T04:00:00.000Z",
    20_100_000_000, 40 * GB);
  await gapEvent(db, "2026-12-30T04:00:00.000Z");
  await evaluateMeteringHealth({ db, now: NOW });
  let row = await reconRow(db, "2026-12-30");
  assert.equal(row.multiplier_status, "frozen");
  const gapBefore = row.cumulative_gap_bytes;

  // Unverified frozen shadow lands in the ledger; D must not
  // move. Then the shadow is verified; D still must not move
  // (D derives from raw metering only -- invariant 1).
  await insertUnverifiedRow(db, "usage_x1", "2026-12-30T05:00:00.000Z");
  await insertUnverifiedRow(db, "usage_x2", "2026-12-30T06:00:00.000Z");
  await evaluateMeteringHealth({ db, now: NOW });
  row = await reconRow(db, "2026-12-30");
  assert.equal(row.multiplier_status, "frozen");
  assert.equal(row.cumulative_gap_bytes, gapBefore);
  assert.equal(await verifySlopeCorrectionShadow(db, {
    nodeRef: NODE, beijingDay: "2026-12-30",
  }), 2);
  await evaluateMeteringHealth({ db, now: NOW });
  row = await reconRow(db, "2026-12-30");
  assert.equal(row.cumulative_gap_bytes, gapBefore);
});

test("evaluator hook: a healed day's unverified shadow flips"
  + " to verified", async (t) => {
  const { db } = await meteringSetup(t);
  // 2026-12-30 with only 10 GB of user samples against
  // 252 GB of NIC traffic: ratio 0.04 -> anomaly verdict ->
  // frozen. The day's correction shadow sits unverified.
  await nicFullDayCoverage(db, "2026-12-29T16:00:00.000Z", "d30h");
  await nicSample(db, "2026-12-30T04:00:00.000Z",
    130 * GB, 152 * GB);
  await userSample(db, "2026-12-30T04:00:00.000Z",
    4 * GB, 6 * GB);
  await insertUnverifiedRow(db, "usage_h1", "2026-12-30T05:00:00.000Z");
  await evaluateMeteringHealth({ db, now: NOW });
  let row = await reconRow(db, "2026-12-30");
  assert.equal(row.multiplier_status, "frozen");
  let ledger = await ledgerRow(db, "usage_h1");
  assert.equal(ledger.correction_verification, "unverified");

  // Late user samples land: the day reconciles to ratio 0.355
  // (ok) with observed 1.52 (green). The reconciliation itself
  // verifies the day's shadow -- no operator action.
  await userSample(db, "2026-12-30T08:00:00.000Z",
    36 * GB, 54 * GB);
  await evaluateMeteringHealth({ db, now: NOW });
  row = await reconRow(db, "2026-12-30");
  assert.equal(row.multiplier_status, "green");
  ledger = await ledgerRow(db, "usage_h1");
  assert.equal(ledger.correction_verification, "verified");
  assert.equal(ledger.correction_extra_bytes, 9_900_000);
});
