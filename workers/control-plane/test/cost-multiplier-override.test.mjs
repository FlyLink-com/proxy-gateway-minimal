// Cost multiplier operator override (2027-01-01, migration
// 0053): the evaluator honours an active override (external
// freeze input exempted, red capped at yellow), expiry regresses
// deterministically with exactly one expired event, the audit
// trail and projection agree, and the write routes enforce the
// ack-identical gate trio. Local Miniflare D1 only, synthetic
// rows; no deployment, no production data.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import { convergeControlToAnchor } from "../src/cost-multiplier.mjs";
import {
  backfillExpiredOverrideEvents, createOverride, revokeOverride,
} from "../src/cost-multiplier-override.mjs";
import { evaluateMeteringHealth } from "../src/metering-health.mjs";
import {
  latestControlMultiplier, slopeControlCorrectionPaused,
  computeSlopeBillingSplit,
} from "../src/slope-billing.mjs";
import { costMultiplierProjection }
  from "../src/admin-cost-multiplier-routes.mjs";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";
import {
  resolveRelayCostMultiplierOverrideRoute, resolveRelayMoneyRoute,
} from "../src/relay-money-entry.mjs";

globalThis.crypto ??= webcrypto;
const NODE = "node-vultr-jp-01";
const HY2 = "channel-vultr-jp-01-hy2";
// 2026-12-31 15:00 Beijing = 07:00 UTC.
const NOW = new Date("2026-12-31T07:00:00.000Z");
const GB = 1_000_000_000;

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function setup(t, { with0048 = true } = {}) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "multiplier-override" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  await applyMigration(db, "0043_metering_health.sql");
  await applyMigration(db, "0045_cost_multiplier.sql");
  if (with0048) await applyMigration(db, "0048_metering_alert_fix.sql");
  await applyMigration(db, "0053_cost_multiplier_override.sql");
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
async function userSample(db, atIso, up, down) {
  seq += 1;
  await db.prepare(
    `INSERT INTO platform_usage_samples
       (id, source_ref, channel_ref, observed_at, upload_bytes,
        download_bytes, total_bytes, sample_digest, created_at)
     VALUES (?, 'test', ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(`u${seq}`, HY2, atIso, up, down, up + down, `ud${seq}`, atIso).run();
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
async function reconRow(db, day) {
  return await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day = ? AND node_ref = ?`,
  ).bind(day, NODE).first();
}
// One full, verdict-ok day: user bytes on HY2 + NIC totals whose
// tx is the day's exit bytes (observed = exit / user).
async function fullDay(db, { dayStartIso, atIso, tag, up, down, rx, tx }) {
  await nicFullDayCoverage(db, dayStartIso, tag);
  await nicSample(db, atIso, rx, tx);
  await userSample(db, atIso, up, down);
}

test("pure: convergence clamp mirrors step's yellow formula", () => {
  // Above the anchor: expansion capped at yesterday's control,
  // convergence toward the anchor passes, floor is the anchor.
  assert.equal(convergeControlToAnchor(1.30, 1.24, 1.20), 1.24);
  assert.equal(convergeControlToAnchor(1.22, 1.24, 1.20), 1.22);
  assert.equal(convergeControlToAnchor(1.10, 1.24, 1.20), 1.20);
  // Below the anchor the segment mirrors: a downward push holds
  // at yesterday's control, rising toward the anchor passes.
  assert.equal(convergeControlToAnchor(1.10, 1.16, 1.20), 1.16);
  assert.equal(convergeControlToAnchor(1.18, 1.16, 1.20), 1.18);
  assert.equal(convergeControlToAnchor(1.30, 1.16, 1.20), 1.20);
});

test("migration 0053: yellow-only and 72h cap enforced by CHECK", async (t) => {
  const { db } = await setup(t);
  const insert = (id, target, effective, expires) => db.prepare(
    `INSERT INTO platform_cost_multiplier_overrides
       (id, node_ref, target_status, reason, created_by, created_at,
        effective_at, expires_at)
     VALUES (?, ?, ?, 'r', 'op', ?, ?, ?)`,
  ).bind(id, NODE, target, effective, effective, expires).run();
  await assert.rejects(
    insert("cmov_green", "green",
      "2026-12-31T00:00:00.000Z", "2027-01-01T00:00:00.000Z"));
  await assert.rejects(
    insert("cmov_long", "yellow",
      "2026-12-31T00:00:00.000Z", "2027-01-03T00:00:01.000Z"));
  // Exactly 72h is allowed (the API's integer-hour maximum).
  await insert("cmov_ok", "yellow",
    "2026-12-31T00:00:00.000Z", "2027-01-03T00:00:00.000Z");
});

test("group 1+3: gap day unfreezes to capped yellow under override;"
  + " correction layer bills, base untouched", async (t) => {
  const { db } = await setup(t);
  // Seed before the window: control 1.55, green, so the yellow
  // cap segment [anchor, prev] is non-degenerate. (Scenario
  // geometry shifted +0.30 with the 1.50 anchor, 2027-01-01
  // raise; the day shapes relative to the anchor are unchanged.)
  await db.prepare(
    `INSERT INTO platform_metering_daily_reconciliation
       (beijing_day, node_ref, user_upload_bytes,
        user_download_bytes, user_sample_rows, nic_rx_bytes,
        nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
        created_at, updated_at, cost_multiplier_observed,
        cost_multiplier_target, cost_multiplier_control,
        cumulative_gap_bytes, gap_delta_bytes, multiplier_status)
     VALUES ('2026-12-23', ?, 0, 0, 0, 0, 0, '{}', 0.4, 'ok',
             '2026-12-23T16:00:00.000Z', '2026-12-23T16:00:00.000Z',
             1.55, 1.50, 1.55, 0, 0, 'green')`,
  ).bind(NODE).run();
  // 2026-12-29: natural yellow day (observed 1.54). Kept small
  // on purpose: the smoothing window is cumulative, so a big
  // yellow day would dilute the next day out of the red band.
  await fullDay(db, {
    dayStartIso: "2026-12-28T16:00:00.000Z",
    atIso: "2026-12-29T04:00:00.000Z", tag: "d29",
    up: 8 * GB, down: 12 * GB, rx: 60 * GB, tx: 30_800_000_000,
  });
  // 2026-12-30: observed 1.59 (inside the 1.60 sanity bound)
  // with the window-smoothed ratio at 1.5817 -- deviation
  // 0.0817, red territory -- plus a gap event: frozen by the
  // gap input alone (verdict itself is ok).
  await fullDay(db, {
    dayStartIso: "2026-12-29T16:00:00.000Z",
    atIso: "2026-12-30T04:00:00.000Z", tag: "d30",
    up: 40 * GB, down: 60 * GB, rx: 85 * GB, tx: 159 * GB,
  });
  await gapEvent(db, "2026-12-30T04:00:00.000Z");

  // No override: the gap day freezes, control held, no id.
  await evaluateMeteringHealth({ db, now: NOW });
  let row = await reconRow(db, "2026-12-30");
  assert.equal(row.multiplier_status, "frozen");
  assert.ok(Math.abs(row.cost_multiplier_control - 1.54) < 1e-9);
  assert.equal(row.cumulative_gap_bytes, 0);
  assert.equal(row.cost_multiplier_override_id, null);
  // Frozen gate: correction layer paused for slope billing.
  let control = await latestControlMultiplier(db, NODE, NOW.toISOString());
  assert.equal(control.status, "frozen");
  assert.equal(slopeControlCorrectionPaused(control), true);
  assert.equal(control.enforceable, false);

  // Active override: two ticks, the day recomputes to capped
  // yellow and stays there (the 2027-01-01 hand-edit failure
  // mode -- next tick reverting the unfreeze -- is gone).
  const created = await createOverride(db, {
    nodeRef: NODE, reason: "12-30 空窗为采集器重启误报，观测不可信",
    durationHours: 24, actor: "cognito-admin:test-op",
    now: "2026-12-31T06:00:00.000Z",
  });
  assert.ok(created.row);
  for (let i = 0; i < 2; i += 1) {
    await evaluateMeteringHealth({ db, now: NOW });
    row = await reconRow(db, "2026-12-30");
    assert.equal(row.multiplier_status, "yellow");
    // Raw law wanted 1.55 (red); the cap holds it at yesterday's
    // control 1.54 -- inside [anchor, prev], never expanded,
    // never washed to a free green.
    assert.ok(Math.abs(row.cost_multiplier_control - 1.54) < 1e-9);
    assert.equal(row.cost_multiplier_override_id, created.row.id);
    assert.equal(row.cumulative_gap_bytes, 5_000_000_000);
  }
  // The natural yellow day before it is untouched by the cap
  // and carries no override id (its input needed no exemption).
  const prev = await reconRow(db, "2026-12-29");
  assert.equal(prev.multiplier_status, "yellow");
  assert.ok(Math.abs(prev.cost_multiplier_control - 1.54) < 1e-9);
  assert.equal(prev.cost_multiplier_override_id, null);

  // Group 3: slope-billing gate on the override-yellow day --
  // correction layer resumes at the converged control, base
  // layer is exactly the anchor, extra = base + correction.
  control = await latestControlMultiplier(db, NODE, NOW.toISOString());
  assert.equal(control.status, "yellow");
  assert.ok(Math.abs(control.multiplier - 1.54) < 1e-9);
  assert.equal(control.enforceable, true);
  assert.equal(slopeControlCorrectionPaused(control), false);
  const split = computeSlopeBillingSplit({
    rawUploadBytes: 10_000_000, rawDownloadBytes: 20_000_000,
    multiplier: control.multiplier,
  });
  assert.equal(split.full.extraBytes,
    split.baseExtraBytes + split.correctionExtraBytes);
  assert.equal(split.baseExtraBytes, 15_000_000);
  assert.ok(split.correctionExtraBytes > 0);
  const baseOnly = computeSlopeBillingSplit({
    rawUploadBytes: 10_000_000, rawDownloadBytes: 20_000_000,
    multiplier: 1.50,
  });
  assert.equal(baseOnly.correctionExtraBytes, 0);
  assert.equal(baseOnly.baseExtraBytes, split.baseExtraBytes);
});

test("group 2: expiry regresses deterministically, one expired event",
  async (t) => {
    // No 0048 on purpose: also exercises the pre-coverage-column
    // INSERT variant with the override column present.
    const { db } = await setup(t, { with0048: false });
    await fullDay(db, {
      dayStartIso: "2026-12-29T16:00:00.000Z",
      atIso: "2026-12-30T04:00:00.000Z", tag: "d30",
      up: 20_100_000_000, down: 40 * GB, rx: 85 * GB,
      tx: 81_135_000_000,
    });
    await gapEvent(db, "2026-12-30T04:00:00.000Z");
    const created = await createOverride(db, {
      nodeRef: NODE, reason: "误冻解除验证",
      durationHours: 10, actor: "cognito-admin:test-op",
      now: "2026-12-30T20:00:00.000Z",
    });
    assert.equal(created.row.expires_at, "2026-12-31T06:00:00.000Z");

    // T1 (Beijing 2026-12-31 08:00): override active, day yellow.
    const t1 = new Date("2026-12-31T00:00:00.000Z");
    await evaluateMeteringHealth({ db, now: t1 });
    let row = await reconRow(db, "2026-12-30");
    assert.equal(row.multiplier_status, "yellow");
    assert.equal(row.cost_multiplier_override_id, created.row.id);

    // T2 (after expiry): the same raw data judges frozen again,
    // the override id clears, and exactly one expired event is
    // backfilled -- a further tick writes no second one.
    for (let i = 0; i < 2; i += 1) {
      await evaluateMeteringHealth({ db, now: NOW });
      row = await reconRow(db, "2026-12-30");
      assert.equal(row.multiplier_status, "frozen");
      assert.equal(row.cost_multiplier_override_id, null);
      const { results } = await db.prepare(
        `SELECT * FROM platform_cost_multiplier_override_events
          WHERE override_id = ? AND event_kind = 'expired'`,
      ).bind(created.row.id).all();
      assert.equal(results.length, 1);
      assert.equal(results[0].actor, "evaluator");
    }
  });

test("group 4: audit trail complete; projection matches tables",
  async (t) => {
    const { db } = await setup(t);
    const first = await createOverride(db, {
      nodeRef: NODE, reason: "空窗误冻，人工解除",
      durationHours: 48, actor: "cognito-admin:sub-1",
      now: "2026-12-31T00:00:00.000Z",
    });
    const revoked = await revokeOverride(db, {
      overrideId: first.row.id, actor: "cognito-admin:sub-1",
      reason: "数据已恢复", now: "2026-12-31T01:00:00.000Z",
    });
    assert.equal(revoked.row.revoked_at, "2026-12-31T01:00:00.000Z");
    const second = await createOverride(db, {
      nodeRef: NODE, reason: "第二条，待自然到期",
      durationHours: 1, actor: "cognito-admin:sub-1",
      now: "2026-12-30T00:00:00.000Z",
    });
    assert.equal(await backfillExpiredOverrideEvents(
      db, NODE, "2026-12-31T02:00:00.000Z"), 1);
    assert.equal(await backfillExpiredOverrideEvents(
      db, NODE, "2026-12-31T02:00:00.000Z"), 0);

    const projection = await costMultiplierProjection(
      db, "2026-12-31T02:00:00.000Z");
    const jp = projection.nodes.find((n) => n.nodeRef === NODE);
    assert.equal(jp.override, null);
    assert.equal(jp.override_history.length, 4);
    assert.deepEqual(jp.override_history.map((e) => e.event_kind),
      ["expired", "revoked", "created", "created"]);
    const createdEvent = jp.override_history.find(
      (e) => e.event_kind === "created" && e.override_id === first.row.id);
    assert.equal(createdEvent.actor, "cognito-admin:sub-1");
    assert.equal(createdEvent.detail.reason, "空窗误冻，人工解除");
    assert.equal(createdEvent.detail.durationHours, 48);
    const expiredEvent = jp.override_history[0];
    assert.equal(expiredEvent.override_id, second.row.id);
    assert.equal(expiredEvent.actor, "evaluator");

    // A fresh active override surfaces in the projection with
    // the operator, reason and expiry the Admin page renders.
    const third = await createOverride(db, {
      nodeRef: NODE, reason: "仍在误冻期",
      durationHours: 12, actor: "cognito-admin:sub-1",
      now: "2026-12-31T03:00:00.000Z",
    });
    const after = await costMultiplierProjection(
      db, "2026-12-31T03:30:00.000Z");
    const jpAfter = after.nodes.find((n) => n.nodeRef === NODE);
    assert.equal(jpAfter.override.id, third.row.id);
    assert.equal(jpAfter.override.target_status, "yellow");
    assert.equal(jpAfter.override.status, "active");
    assert.equal(jpAfter.override.reason, "仍在误冻期");
    assert.equal(jpAfter.override.created_by, "cognito-admin:sub-1");
    assert.equal(jpAfter.override.expires_at,
      "2026-12-31T15:00:00.000Z");
  });

test("group 6: exempted day that computes green is capped at"
  + " yellow with the convergence clamp", async (t) => {
  const { db } = await setup(t);
  // Seed: control 1.52, green, cumulative gap 2 GB, so the
  // convergence segment [anchor, prev] = [1.50, 1.52] can bite
  // an expanding value. (Observed is kept at 1.525, safely
  // inside the green band; the geometry is the pre-raise
  // scenario shifted +0.30 with the 1.50 anchor.)
  await db.prepare(
    `INSERT INTO platform_metering_daily_reconciliation
       (beijing_day, node_ref, user_upload_bytes,
        user_download_bytes, user_sample_rows, nic_rx_bytes,
        nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
        created_at, updated_at, cost_multiplier_observed,
        cost_multiplier_target, cost_multiplier_control,
        cumulative_gap_bytes, gap_delta_bytes, multiplier_status)
     VALUES ('2026-12-23', ?, 0, 0, 0, 0, 0, '{}', 0.4, 'ok',
             '2026-12-23T16:00:00.000Z', '2026-12-23T16:00:00.000Z',
             1.525, 1.50, 1.52, 2000000000, 0, 'green')`,
  ).bind(NODE).run();
  // 2026-12-30: observed 1.525 (deviation 0.025, green band)
  // plus a gap event -- the gap input alone freezes it. The
  // raw law, unfrozen, computes green with control 1.52875
  // (an expansion above yesterday's 1.52, driven by the
  // seeded cumulative gap).
  await fullDay(db, {
    dayStartIso: "2026-12-29T16:00:00.000Z",
    atIso: "2026-12-30T04:00:00.000Z", tag: "d30g",
    up: 40 * GB, down: 60 * GB, rx: 130 * GB,
    tx: 152_500_000_000,
  });
  await gapEvent(db, "2026-12-30T04:00:00.000Z");

  // No override: the gap day freezes, control and cumulative
  // gap held, no id.
  await evaluateMeteringHealth({ db, now: NOW });
  let row = await reconRow(db, "2026-12-30");
  assert.equal(row.multiplier_status, "frozen");
  assert.ok(Math.abs(row.cost_multiplier_control - 1.52) < 1e-9);
  assert.equal(row.cumulative_gap_bytes, 2_000_000_000);
  assert.equal(row.cost_multiplier_override_id, null);

  // Active override: the exemption feeds the step, the raw
  // verdict is green -- the strict cap lands it yellow, and
  // the convergence clamp holds the control at yesterday's
  // 1.52 instead of the raw expanding 1.52875.
  const created = await createOverride(db, {
    nodeRef: NODE, reason: "空窗误冻，观测本身落在绿带",
    durationHours: 24, actor: "cognito-admin:test-op",
    now: "2026-12-31T06:00:00.000Z",
  });
  assert.ok(created.row);
  await evaluateMeteringHealth({ db, now: NOW });
  row = await reconRow(db, "2026-12-30");
  assert.equal(row.multiplier_status, "yellow");
  assert.ok(Math.abs(row.cost_multiplier_control - 1.52) < 1e-9);
  assert.equal(row.cost_multiplier_override_id, created.row.id);
  // The day really fed the step (its 0.5 GB gap delta
  // accumulated onto the seeded 2 GB); only the band and
  // the expansion were capped.
  assert.equal(row.cumulative_gap_bytes, 2_500_000_000);
});

test("group 6: clean green day under an active override keeps"
  + " the law's green verdict", async (t) => {
  const { db } = await setup(t);
  await db.prepare(
    `INSERT INTO platform_metering_daily_reconciliation
       (beijing_day, node_ref, user_upload_bytes,
        user_download_bytes, user_sample_rows, nic_rx_bytes,
        nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
        created_at, updated_at, cost_multiplier_observed,
        cost_multiplier_target, cost_multiplier_control,
        cumulative_gap_bytes, gap_delta_bytes, multiplier_status)
     VALUES ('2026-12-23', ?, 0, 0, 0, 0, 0, '{}', 0.4, 'ok',
             '2026-12-23T16:00:00.000Z', '2026-12-23T16:00:00.000Z',
             1.525, 1.50, 1.52, 2000000000, 0, 'green')`,
  ).bind(NODE).run();
  // Same green-band day but NO gap event and an ok verdict:
  // nothing to exempt, so the override never feeds this day.
  await fullDay(db, {
    dayStartIso: "2026-12-29T16:00:00.000Z",
    atIso: "2026-12-30T04:00:00.000Z", tag: "d30c",
    up: 40 * GB, down: 60 * GB, rx: 130 * GB,
    tx: 152_500_000_000,
  });
  const created = await createOverride(db, {
    nodeRef: NODE, reason: "同节点另有误冻日，本日干净",
    durationHours: 24, actor: "cognito-admin:test-op",
    now: "2026-12-31T06:00:00.000Z",
  });
  assert.ok(created.row);
  await evaluateMeteringHealth({ db, now: NOW });
  const row = await reconRow(db, "2026-12-30");
  // Untouched by the cap: green stands, the raw expanding
  // control 1.52875 stands, and no override id is claimed.
  assert.equal(row.multiplier_status, "green");
  assert.ok(Math.abs(row.cost_multiplier_control - 1.52875) < 1e-9);
  assert.equal(row.cost_multiplier_override_id, null);
});

// ---- Write routes (group 5) --------------------------------

const ROUTE_NOW = Date.parse("2026-12-31T12:00:00.000Z");
const OVERRIDES_PATH =
  "/api/admin/platform/metering/cost-multiplier/overrides";
const ROUTE_MIGRATIONS = [
  "0001_accounts_slice.sql",
  "0020_writer_authority_global_slice.sql",
  // 0043 creates the reconciliation table 0053 alters.
  "0043_metering_health.sql",
  "0053_cost_multiplier_override.sql",
];

async function routeSetup(t, {
  actorOverrides = {}, envOverrides = {},
} = {}) {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: ["CONTROL_DB"],
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("CONTROL_DB");
  for (const name of ROUTE_MIGRATIONS) {
    const sql = await readFile(
      new URL(`../migrations/${name}`, import.meta.url), "utf8");
    await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
  }
  await db.batch([
    db.prepare(
      `CREATE TABLE checkout_candidate_marker (
         singleton INTEGER PRIMARY KEY, mode TEXT NOT NULL)`),
    db.prepare(
      "INSERT INTO checkout_candidate_marker VALUES (1, 'synthetic_only')"),
    db.prepare(
      `INSERT INTO platform_accounts VALUES
         ('acct-actor','owner-a','active','2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ?)`).bind(JSON.stringify({
        ops_role: "super_admin",
      })),
    db.prepare(
      `INSERT INTO platform_accounts VALUES
         ('acct-reader','owner-r','active','2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ?)`).bind(JSON.stringify({
        ops_capabilities: ["ops.read"],
      })),
    db.prepare(
      `INSERT INTO platform_accounts VALUES
         ('acct-plain','owner-p','active','2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', '{}')`),
    db.prepare(
      `INSERT INTO platform_writer_authority_global
         (singleton, authority, phase, epoch, changed_at, receipt_ref)
       VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-30T00:00:00.000Z',
               'synth')`),
    db.prepare(
      `UPDATE platform_writer_authority_global
          SET authority='D1', phase='D1_ACTIVE', epoch=21,
              changed_at='2026-12-30T00:00:01.000Z'
        WHERE singleton=1`),
  ]);
  const env = {
    CONTROL_DB: db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    ...envOverrides,
  };
  const actor = {
    subject: "admin-subject-1", accountRef: "acct-actor",
    authTime: Math.floor(ROUTE_NOW / 1000) - 60,
    expiresAt: Math.floor(ROUTE_NOW / 1000) + 3600,
    ...actorOverrides,
  };
  const options = { now: ROUTE_NOW, sessionValidator: async () => ({ actor }) };
  const call = async (path, body, callActor = actor) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env, { ...options, sessionValidator: async () => ({ actor: callActor }) },
    );
    return { status: response.status, body: await response.json() };
  };
  return { db, call, actor };
}

test("group 5: gates -- capability, fresh MFA, write gate", async (t) => {
  const { call, actor } = await routeSetup(t);
  const plain = { ...actor, accountRef: "acct-plain" };
  const reader = { ...actor, accountRef: "acct-reader" };
  const body = { nodeRef: NODE, reason: "误冻", durationHours: 24 };
  for (const who of [plain, reader]) {
    const denied = await call(OVERRIDES_PATH, body, who);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "ops_capability_forbidden");
  }
  const stale = await call(OVERRIDES_PATH, body, {
    ...actor, authTime: Math.floor(ROUTE_NOW / 1000) - 3600,
  });
  assert.equal(stale.status, 403);
  assert.equal(stale.body.error, "admin_fresh_mfa_required");
  // Gate closed (no isolation mode, no production flags): 503
  // before any write is attempted.
  const closed = await routeSetup(t, {
    envOverrides: { BUSINESS_WRITE_ISOLATION_MODE: undefined },
  });
  const gated = await closed.call(OVERRIDES_PATH, body);
  assert.equal(gated.status, 503);
});

test("group 5: validation, create/revoke lifecycle, conflicts", async (t) => {
  const { db, call } = await routeSetup(t);
  const bad73 = await call(OVERRIDES_PATH, {
    nodeRef: NODE, reason: "误冻", durationHours: 73,
  });
  assert.equal(bad73.status, 400);
  const green = await call(OVERRIDES_PATH, {
    nodeRef: NODE, reason: "误冻", durationHours: 24,
    targetStatus: "green",
  });
  assert.equal(green.status, 400);
  const unknown = await call(OVERRIDES_PATH, {
    nodeRef: "node-nope-99", reason: "误冻", durationHours: 24,
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, "unknown_node");
  const emptyReason = await call(OVERRIDES_PATH, {
    nodeRef: NODE, reason: "  ", durationHours: 24,
  });
  assert.equal(emptyReason.status, 400);

  const created = await call(OVERRIDES_PATH, {
    nodeRef: NODE, reason: " 12-30 空窗误冻 ", durationHours: 24,
  });
  assert.equal(created.status, 200);
  assert.ok(created.body.override.id.startsWith("cmov_"));
  assert.equal(created.body.override.target_status, "yellow");
  assert.equal(created.body.override.status, "active");
  assert.equal(created.body.override.reason, "12-30 空窗误冻");
  assert.equal(created.body.override.created_by,
    "cognito-admin:admin-subject-1");
  assert.equal(created.body.override.expires_at,
    "2027-01-01T12:00:00.000Z");
  const events = (await db.prepare(
    `SELECT * FROM platform_cost_multiplier_override_events
      WHERE override_id = ? ORDER BY created_at`,
  ).bind(created.body.override.id).all()).results;
  assert.equal(events.length, 1);
  assert.equal(events[0].event_kind, "created");
  assert.equal(events[0].actor, "cognito-admin:admin-subject-1");

  const duplicate = await call(OVERRIDES_PATH, {
    nodeRef: NODE, reason: "再来一条", durationHours: 12,
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error, "override_already_active");

  const missing = await call(
    `${OVERRIDES_PATH}/cmov_missing/revoke`, {});
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "override_not_found");

  const revoked = await call(
    `${OVERRIDES_PATH}/${created.body.override.id}/revoke`,
    { reason: "已恢复" });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.override.status, "revoked");
  assert.equal(revoked.body.override.revoke_reason, "已恢复");
  const again = await call(
    `${OVERRIDES_PATH}/${created.body.override.id}/revoke`, {});
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "override_not_active");
});

test("relay: override writes map to Worker paths, no query", () => {
  assert.deepEqual(
    resolveRelayCostMultiplierOverrideRoute(
      "/api/write/v1/admin/platform/metering/cost-multiplier/overrides"),
    {
      workerPath:
        "/api/admin/platform/metering/cost-multiplier/overrides",
      kind: "ops_alert_write", method: "POST",
    });
  assert.deepEqual(
    resolveRelayCostMultiplierOverrideRoute(
      "/api/write/v1/admin/platform/metering/cost-multiplier/overrides/cmov_abc/revoke"),
    {
      workerPath:
        "/api/admin/platform/metering/cost-multiplier/overrides/cmov_abc/revoke",
      kind: "ops_alert_write", method: "POST",
    });
  assert.equal(resolveRelayCostMultiplierOverrideRoute(
    "/api/write/v1/admin/platform/metering/cost-multiplier/overrides",
    "?x=1"), null);
  assert.equal(resolveRelayCostMultiplierOverrideRoute(
    "/api/read/v1/admin/platform/metering/cost-multiplier/overrides"),
  null);
  assert.deepEqual(
    resolveRelayMoneyRoute(
      "/api/write/v1/admin/platform/metering/cost-multiplier/overrides/cmov_abc/revoke"),
    {
      workerPath:
        "/api/admin/platform/metering/cost-multiplier/overrides/cmov_abc/revoke",
      kind: "ops_alert_write", method: "POST",
    });
});
