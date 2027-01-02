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
import {
  costMultiplierProjection, handleAdminCostMultiplier,
} from "../src/admin-cost-multiplier-routes.mjs";
import { handleAdminOpsAlerts }
  from "../src/admin-ops-alert-routes.mjs";
import {
  resolveRelayCostMultiplierRoute, resolveRelayMoneyRoute,
} from "../src/relay-money-entry.mjs";

globalThis.crypto ??= webcrypto;
const GB = 1_000_000_000;

test("Yi example: exit 71.89GB user 60.1GB pulls control below anchor", () => {
  // Law-mechanics scenario at the historical anchor: pin the
  // target explicitly (production anchor is 1.50 since the
  // 2027-01-01 raise; the law itself is anchor-relative).
  const r = costMultiplierStep({
    userBytes: 60.1 * GB, exitBytes: 71.89 * GB,
    windowUserBytes: 60.1 * GB, windowExitBytes: 71.89 * GB,
    target: 1.20, previousControl: 1.20,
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
      target: 1.20,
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
    target: 1.20, previousControl: 1.20,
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

test("yellow band: correction may converge, never expand (2027-01-01)", () => {
  // Smoothed 1.26 -> deviation 0.06 = yellow in all three cases.
  const base = {
    userBytes: 100 * GB, exitBytes: 126 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 126 * GB,
    target: 1.20,
  };
  // Expansion blocked: control 1.21 would rise to 1.23 under
  // the plain law; yellow holds it at the previous control.
  const expand = costMultiplierStep({
    ...base, previousControl: 1.21, previousGapBytes: 0,
  });
  assert.equal(expand.multiplierStatus, "yellow");
  assert.ok(Math.abs(expand.costMultiplierControl - 1.21) < 0.001,
    `yellow expansion must hold, got ${expand.costMultiplierControl}`);
  // Convergence allowed: control 1.25 falls toward the anchor.
  const converge = costMultiplierStep({
    ...base, previousControl: 1.25, previousGapBytes: 0,
  });
  assert.equal(converge.multiplierStatus, "yellow");
  assert.ok(Math.abs(converge.costMultiplierControl - 1.24) < 0.001,
    `yellow convergence must pass, got ${converge.costMultiplierControl}`);
  assert.ok(converge.costMultiplierControl < 1.25);
  // Below-anchor side mirrors: control 1.15 may rise toward
  // the anchor but not past yesterday's distance on the far
  // side; a downward push in yellow holds at the previous value.
  const below = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 114 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 114 * GB,
    previousControl: 1.15, previousGapBytes: 0, target: 1.20,
  });
  assert.equal(below.multiplierStatus, "yellow");
  assert.ok(below.costMultiplierControl >= 1.15
    && below.costMultiplierControl <= 1.20,
    `yellow below-anchor must stay in [prev, anchor], got ${
      below.costMultiplierControl}`);
  // Below-anchor EXPANSION is blocked too (discriminating:
  // without the yellow clamp this lands on 1.17, widening
  // |correction| from 0.02 to 0.03; with it, held at 1.18).
  const belowExpand = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 114 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 114 * GB,
    previousControl: 1.18, previousGapBytes: 0, target: 1.20,
  });
  assert.equal(belowExpand.multiplierStatus, "yellow");
  assert.ok(Math.abs(belowExpand.costMultiplierControl - 1.18) < 0.001,
    `yellow below-anchor expansion must hold, got ${
      belowExpand.costMultiplierControl}`);
});

test("green band: correction still expands under slope limits", () => {
  const r = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 122 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 122 * GB,
    previousControl: 1.21, previousGapBytes: 2 * GB,
    target: 1.20,
  });
  assert.equal(r.multiplierStatus, "green");
  assert.ok(Math.abs(r.costMultiplierControl - 1.23) < 0.001,
    `green expansion expected, got ${r.costMultiplierControl}`);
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
  ).bind(at, at, at, 78 * GB, 89.9 * GB, at).run();
  // Full-day NIC coverage (400 zero-byte samples spanning the
  // Beijing day): a lone noon sample is a half-covered day and
  // freezes multiplier judgement as insufficient_sample.
  const covAt = "strftime('%Y-%m-%dT%H:%M:%S.000Z',"
    + " '2026-12-29T16:00:00.000Z', printf('+%d seconds', n * 216))";
  await db.prepare(
    `WITH RECURSIVE seq(n) AS (
       SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 399)
     INSERT INTO platform_node_traffic_samples
       (id, sample_digest, node_ref, counter_kind, counter_key,
        interval_started_at, interval_ended_at, observed_at,
        rx_delta_bytes, tx_delta_bytes, source_ref, created_at)
     SELECT 'cov' || n, 'covd' || n, 'node-vultr-jp-01', 'nic',
       'eth0', ${covAt}, ${covAt}, ${covAt}, 0, 0, 'coverage', ${covAt}
     FROM seq`,
  ).run();
  const now = new Date("2026-12-31T07:00:00.000Z");
  await evaluateMeteringHealth({ db, now });
  const row1 = await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day='2026-12-30' AND node_ref='node-vultr-jp-01'`,
  ).first();
  // Scenario re-based to the 1.50 anchor (2027-01-01 raise):
  // exit 89.9GB on user 60.1GB is observed 1.4958, a green day
  // just below the anchor; the gap accrues at the seeded
  // control (the anchor) and the control eases to ~1.4938.
  assert.equal(row1.multiplier_status, "green");
  assert.equal(row1.cost_multiplier_target, 1.5);
  assert.ok(Math.abs(row1.cost_multiplier_control - 1.4938) < 0.002);
  assert.equal(row1.cumulative_gap_bytes, -250_000_000);
  await evaluateMeteringHealth({ db, now });
  const row2 = await db.prepare(
    `SELECT * FROM platform_metering_daily_reconciliation
      WHERE beijing_day='2026-12-30' AND node_ref='node-vultr-jp-01'`,
  ).first();
  assert.equal(row2.cumulative_gap_bytes, row1.cumulative_gap_bytes);
  assert.equal(row2.cost_multiplier_control, row1.cost_multiplier_control);
});

test("asymmetric slope: up 0.02/day, down 0.01/day", () => {
  const up = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 135 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 135 * GB,
    target: 1.20, previousControl: 1.20,
  });
  assert.ok(Math.abs(up.costMultiplierControl - 1.22) < 1e-9);
  const down = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 110 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 110 * GB,
    target: 1.20, previousControl: 1.20,
  });
  // Suggestion is far below, but the down slope caps the move.
  assert.ok(down.costMultiplierSuggested < 1.19);
  assert.ok(Math.abs(down.costMultiplierControl - 1.19) < 1e-9);
});

test("correction term clamped to ±0.05 on its own", () => {
  const high = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 150 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 150 * GB,
    previousGapBytes: 50 * GB, target: 1.20,
  });
  assert.ok(Math.abs(high.costMultiplierSuggested - 1.25) < 1e-9);
  const low = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 95 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 95 * GB,
    previousGapBytes: -50 * GB, target: 1.20,
  });
  assert.ok(Math.abs(low.costMultiplierSuggested - 1.15) < 1e-9);
});

test("deadband: near anchor + negligible gap -> exactly anchor", () => {
  const r = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 120.5 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 120.5 * GB,
    previousControl: 1.22, previousGapBytes: 1.4 * GB,
    target: 1.20,
  });
  assert.equal(r.costMultiplierControl, 1.20);
  assert.equal(r.costMultiplierSuggested, 1.20);
  // Same observation but a material gap: no deadband.
  const material = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 120.5 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 120.5 * GB,
    previousControl: 1.22, previousGapBytes: 6 * GB,
    target: 1.20,
  });
  assert.notEqual(material.costMultiplierControl, 1.20);
});

test("saturation anti-windup: D pauses while saturated", () => {
  // Slope-saturated upward with a positive gap delta: D frozen.
  const slopeSat = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 135 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 135 * GB,
    previousGapBytes: 2 * GB, target: 1.20, previousControl: 1.20,
  });
  assert.equal(slopeSat.cumulativeGapBytes, 2 * GB);
  assert.ok(slopeSat.gapDeltaBytes > 0);
  // Previous control already at the hard clamp (1.55 since the
  // 2027-01-01 raise), gap still growing: D frozen even though
  // control eases down the slope. Exit 158GB keeps the gap
  // delta positive against a 1.55 control while the observed
  // ratio stays inside the 1.60 sanity bound.
  const atClamp = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 158 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 158 * GB,
    previousControl: 1.55, previousGapBytes: 5 * GB,
    target: 1.20,
  });
  assert.equal(atClamp.cumulativeGapBytes, 5 * GB);
  // A delta that unwinds D always accumulates, saturated or not.
  const unwind = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 120 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 135 * GB,
    previousControl: 1.22, previousGapBytes: 6 * GB,
    target: 1.20,
  });
  assert.ok(unwind.gapDeltaBytes < 0);
  assert.ok(Math.abs(unwind.costMultiplierControl - 1.24) < 1e-9);
  assert.equal(unwind.cumulativeGapBytes,
    6 * GB + unwind.gapDeltaBytes);
});

test("window stability: 3-day suggestion median ignores spikes", () => {
  const spike = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 135 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 135 * GB,
    previousSuggestions: [1.20, 1.20],
    target: 1.20, previousControl: 1.20,
  });
  assert.ok(spike.costMultiplierSuggested > 1.20);
  assert.equal(spike.costMultiplierControl, 1.20);
  // Sustained shift passes the median and moves on the slope.
  const sustained = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 135 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 135 * GB,
    previousSuggestions: [1.20, 1.25],
    target: 1.20, previousControl: 1.20,
  });
  assert.ok(Math.abs(sustained.costMultiplierControl - 1.22) < 1e-9);
});

test("relay whitelist: exact cost-multiplier read, no query", () => {
  assert.deepEqual(
    resolveRelayCostMultiplierRoute(
      "/api/read/v1/admin/platform/metering/cost-multiplier"),
    {
      workerPath: "/api/admin/platform/metering/cost-multiplier",
      kind: "ops_alert_read", method: "GET",
    });
  assert.equal(resolveRelayCostMultiplierRoute(
    "/api/read/v1/admin/platform/metering/cost-multiplier",
    "?x=1"), null);
  assert.equal(resolveRelayCostMultiplierRoute(
    "/api/write/v1/admin/platform/metering/cost-multiplier"), null);
  assert.deepEqual(
    resolveRelayMoneyRoute(
      "/api/read/v1/admin/platform/metering/cost-multiplier"),
    {
      workerPath: "/api/admin/platform/metering/cost-multiplier",
      kind: "ops_alert_read", method: "GET",
    });
});

async function routeDb(t, { migrations = [] } = {}) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "cost-multiplier-route" }, d1Persist: false,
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
  ]);
  for (const m of migrations) await applyMigration(db, m);
  return db;
}

function routeGet(db, accountRef, path =
  "/api/admin/platform/metering/cost-multiplier") {
  return handleAdminCostMultiplier(
    new Request(`https://worker.test${path}`),
    { CONTROL_DB: db },
    { now: Date.parse("2026-12-31T00:00:00.000Z") },
    { subject: "admin-1", accountRef });
}

test("route: permission gate, pre-migration not_collected", async (t) => {
  const db = await routeDb(t);
  const denied = await routeGet(db, "plain");
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, "ops_capability_forbidden");
  for (const who of ["ops", "node"]) {
    const res = await routeGet(db, who);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.schemaVersion, "admin-cost-multiplier/v1");
    assert.equal(body.generatedAt, "2026-12-31T00:00:00.000Z");
    assert.ok(body.nodes.length >= 1);
    for (const node of body.nodes) {
      assert.equal(node.multiplier_status, "not_collected");
      assert.equal(node.cost_multiplier_observed, null);
      assert.equal(node.cost_multiplier_target, 1.50);
      assert.equal(node.cost_multiplier_control, null);
      assert.equal(node.cumulative_gap_gb, 0);
      assert.equal(node.user_traffic_gb, null);
      assert.equal(node.egress_traffic_gb, null);
      assert.equal(node.window_days, null);
      assert.equal(node.updated_at, null);
    }
  }
  const badQuery = await routeGet(db, "ops",
    "/api/admin/platform/metering/cost-multiplier?x=1");
  assert.equal(badQuery.status, 400);
  const wrongPath = await routeGet(db, "ops", "/api/admin/other");
  assert.equal(wrongPath, null);
});

test("route: snake-case measured node from reconciliation", async (t) => {
  const db = await routeDb(t, {
    migrations: ["0043_metering_health.sql",
      "0045_cost_multiplier.sql"],
  });
  await db.prepare(
    `INSERT INTO platform_metering_daily_reconciliation
       (beijing_day, node_ref, user_upload_bytes,
        user_download_bytes, user_sample_rows, nic_rx_bytes,
        nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
        created_at, updated_at, cost_multiplier_observed,
        cost_multiplier_target, cost_multiplier_control,
        cumulative_gap_bytes, gap_delta_bytes, multiplier_status)
     VALUES ('2026-12-30', 'node-vultr-jp-01', 20100000000,
             40000000000, 1, 78000000000, 71890000000, '{}',
             0.836, 'ok', '2026-12-30T16:00:00.000Z',
             '2026-12-30T16:00:00.000Z', 1.196, 1.20, 1.194,
             -230000000, -230000000, 'green')`,
  ).run();
  const res = await routeGet(db, "node");
  assert.equal(res.status, 200);
  const body = await res.json();
  const jp = body.nodes.find((n) => n.nodeRef === "node-vultr-jp-01");
  assert.equal(jp.nodeLabel, "日本东京节点");
  assert.equal(jp.cost_multiplier_observed, 1.196);
  assert.equal(jp.cost_multiplier_target, 1.20);
  assert.equal(jp.cost_multiplier_control, 1.194);
  assert.ok(Math.abs(jp.cumulative_gap_gb - -0.23) < 1e-9);
  assert.equal(jp.multiplier_status, "green");
  assert.ok(Math.abs(jp.user_traffic_gb - 60.1) < 1e-9);
  assert.ok(Math.abs(jp.egress_traffic_gb - 71.89) < 1e-9);
  assert.equal(jp.window_days, 1);
  assert.equal(jp.updated_at, "2026-12-30T16:00:00.000Z");
  // The other known node has no row: honest not_collected.
  const other = body.nodes.find((n) => n.nodeRef !== "node-vultr-jp-01");
  assert.equal(other.multiplier_status, "not_collected");
  // No camelCase multiplier fields leak into the snake contract.
  assert.equal("costMultiplierControl" in jp, false);
});

// Relay bypass: the standalone relay read 404s on the Vercel
// Hobby function cap, so the same projection rides the already
// relay-reachable ops-alerts/health response (#1227 precedent).
async function healthTables(db) {
  await db.batch([
    db.prepare(`CREATE TABLE platform_ops_alerts (
      id TEXT PRIMARY KEY, alert_key TEXT, kind TEXT,
      severity TEXT, state TEXT, first_fired_at TEXT)`),
    db.prepare(`CREATE TABLE platform_payment_orders (
      payment_order_ref TEXT PRIMARY KEY, payment_method TEXT,
      status TEXT, provider_order_ref TEXT, created_at TEXT,
      updated_at TEXT)`),
  ]);
}

function healthGet(db, accountRef) {
  return handleAdminOpsAlerts(
    new Request(
      "https://worker.test/api/admin/platform/ops-alerts/health"),
    { CONTROL_DB: db },
    { now: Date.parse("2026-12-31T00:00:00.000Z") },
    { subject: "admin-1", accountRef });
}

test("health ride-along: identical contract, same gate", async (t) => {
  const db = await routeDb(t, {
    migrations: ["0043_metering_health.sql",
      "0045_cost_multiplier.sql"],
  });
  await healthTables(db);
  await db.prepare(
    `INSERT INTO platform_metering_daily_reconciliation
       (beijing_day, node_ref, user_upload_bytes,
        user_download_bytes, user_sample_rows, nic_rx_bytes,
        nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
        created_at, updated_at, cost_multiplier_observed,
        cost_multiplier_target, cost_multiplier_control,
        cumulative_gap_bytes, gap_delta_bytes, multiplier_status)
     VALUES ('2026-12-30', 'node-vultr-jp-01', 20100000000,
             40000000000, 1, 78000000000, 71890000000, '{}',
             0.836, 'ok', '2026-12-30T16:00:00.000Z',
             '2026-12-30T16:00:00.000Z', 1.196, 1.20, 1.194,
             -230000000, -230000000, 'green')`,
  ).run();
  const res = await healthGet(db, "ops");
  assert.equal(res.status, 200);
  const health = await res.json();
  // Lights are untouched by the ride-along.
  assert.equal(health.schemaVersion, "admin-ops-health/v1");
  assert.ok(health.lights.payment);
  assert.ok(health.lights.metering);
  assert.equal(health.costMultiplier.schemaVersion,
    "admin-cost-multiplier/v1");
  assert.equal(health.costMultiplier.generatedAt, health.generatedAt);
  const jp = health.costMultiplier.nodes
    .find((n) => n.nodeRef === "node-vultr-jp-01");
  assert.equal(jp.multiplier_status, "green");
  assert.equal(jp.cost_multiplier_observed, 1.196);
  assert.equal(jp.cost_multiplier_control, 1.194);
  // Byte-identical to the standalone route at the same instant:
  // the frontend parser sees one contract, whichever path served.
  const standalone = await (await routeGet(db, "ops")).json();
  assert.deepEqual(health.costMultiplier, standalone);
  // Same gate: a plain admin gets neither lights nor multiplier.
  const denied = await healthGet(db, "plain");
  assert.equal(denied.status, 403);
  assert.equal("costMultiplier" in await denied.json(), false);
});

test("health ride-along: multiplier failure degrades, lights stay",
  async (t) => {
    const db = await routeDb(t); // no reconciliation table at all
    await healthTables(db);
    const res = await healthGet(db, "node");
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.ok(health.lights.payment);
    assert.ok(health.costMultiplier.nodes.length >= 1);
    for (const node of health.costMultiplier.nodes) {
      assert.equal(node.multiplier_status, "not_collected");
      assert.equal(node.cost_multiplier_observed, null);
      assert.equal(node.cost_multiplier_target, 1.50);
    }
    // A db handle that throws on every multiplier query (but
    // serves the health sources) still cannot blank the lights.
    const flaky = {
      prepare(sql) {
        if (sql.includes("platform_metering_daily_reconciliation")) {
          throw new Error("multiplier source down");
        }
        return db.prepare(sql);
      },
    };
    const degraded = await (await healthGet(flaky, "ops")).json();
    assert.ok(degraded.lights.payment);
    assert.ok(degraded.costMultiplier.nodes
      .every((n) => n.multiplier_status === "not_collected"));
    // The exported projection itself never throws, even with a
    // wholly broken handle.
    const projection = await costMultiplierProjection(
      { prepare() { throw new Error("down"); } },
      "2026-12-31T00:00:00.000Z");
    assert.equal(projection.schemaVersion, "admin-cost-multiplier/v1");
    assert.equal(projection.generatedAt, "2026-12-31T00:00:00.000Z");
    assert.ok(projection.nodes.length >= 1);
    assert.ok(projection.nodes
      .every((n) => n.multiplier_status === "not_collected"));
  });

test("projection days: latest 14 multiplier days, oldest first",
  async (t) => {
    const db = await routeDb(t, {
      migrations: ["0043_metering_health.sql",
        "0045_cost_multiplier.sql"],
    });
    // 16 reconciled days (2026-12-15..30); the series keeps the
    // latest 14 in chart order with per-day observed/target/
    // control/status for the Admin curve.
    for (let i = 0; i < 16; i += 1) {
      const day = `2026-12-${String(15 + i).padStart(2, "0")}`;
      await db.prepare(
        `INSERT INTO platform_metering_daily_reconciliation
           (beijing_day, node_ref, user_upload_bytes,
            user_download_bytes, user_sample_rows, nic_rx_bytes,
            nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
            created_at, updated_at, cost_multiplier_observed,
            cost_multiplier_target, cost_multiplier_control,
            cumulative_gap_bytes, gap_delta_bytes, multiplier_status)
         VALUES (?, 'node-vultr-jp-01', 0, 60000000000, 1,
                 78000000000, 71890000000, '{}', 0.4, 'ok',
                 '2026-12-31T00:00:00.000Z',
                 '2026-12-31T00:00:00.000Z', ?, 1.2, ?, 0, 0,
                 'green')`,
      ).bind(day, 1.19 + i * 0.001, 1.195 + i * 0.001).run();
    }
    const projection = await costMultiplierProjection(
      db, "2026-12-31T00:00:00.000Z");
    const jp = projection.nodes
      .find((n) => n.nodeRef === "node-vultr-jp-01");
    assert.equal(jp.days.length, 14);
    assert.equal(jp.days[0].beijing_day, "2026-12-17");
    assert.equal(jp.days.at(-1).beijing_day, "2026-12-30");
    assert.deepEqual(Object.keys(jp.days[0]).sort(),
      ["beijing_day", "control", "observed", "status", "target"]);
    assert.ok(Math.abs(jp.days.at(-1).observed - 1.205) < 1e-9);
    assert.equal(jp.days.at(-1).target, 1.2);
    assert.ok(Math.abs(jp.days.at(-1).control - 1.21) < 1e-9);
    assert.equal(jp.days.at(-1).status, "green");
    // Ascending, no gaps in the retained window.
    const days = jp.days.map((d) => d.beijing_day);
    assert.deepEqual(days, [...days].sort());
    // The unmeasured node carries an empty series, not a fake one.
    const other = projection.nodes
      .find((n) => n.nodeRef !== "node-vultr-jp-01");
    assert.equal(other.multiplier_status, "not_collected");
    assert.deepEqual(other.days, []);
  });

test("insufficient sample day never judges red", () => {
  // Japan first-day shape: observed 1.329 on a half day would
  // be red on a full day; with insufficient coverage judgement
  // freezes neutral and control/gap/suggestion do not move.
  const r = costMultiplierStep({
    userBytes: 10 * GB, exitBytes: 13.29 * GB,
    windowUserBytes: 0, windowExitBytes: 0,
    previousControl: 1.2, previousGapBytes: 123,
    insufficientSample: true,
  });
  assert.equal(r.multiplierStatus, "insufficient_sample");
  assert.equal(r.costMultiplierControl, 1.2);
  assert.equal(r.cumulativeGapBytes, 123);
  assert.equal(r.costMultiplierSuggested, null);
  assert.ok(Math.abs(r.costMultiplierObserved - 1.329) < 0.001);
});
