// Ops daily trends (opsTrends on ops-alerts/health): fixed
// frontend contract, 30 Beijing days oldest-first, traffic from
// the daily reconciliation summed across nodes, payment
// QR-issuance caliber identical to payment-health, latency null
// (no collector), missing days/sources degrade to nulls and
// never 500 or blank the lights.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  OPS_TRENDS_WINDOW_DAYS, opsTrendsProjection, opsTrendsWindow,
} from "../src/admin-ops-trends.mjs";
import { handleAdminOpsAlerts }
  from "../src/admin-ops-alert-routes.mjs";

globalThis.crypto ??= webcrypto;
const GB = 1_000_000_000;
// Beijing 2026-12-31 08:00; window = 2026-12-02 .. 2026-12-31.
const AT = "2026-12-31T00:00:00.000Z";

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function routeDb(t, { migrations = [] } = {}) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "ops-trends" }, d1Persist: false,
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
    { now: Date.parse(AT) },
    { subject: "admin-1", accountRef });
}

async function insertRecon(db, {
  day, node = "node-vultr-jp-01", up = 0, down = 0, rx = 0, tx = 0,
}) {
  await db.prepare(
    `INSERT INTO platform_metering_daily_reconciliation
       (beijing_day, node_ref, user_upload_bytes,
        user_download_bytes, user_sample_rows, nic_rx_bytes,
        nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, 7, ?, ?, '{}', NULL, 'ok', ?, ?)`,
  ).bind(day, node, up, down, rx, tx, AT, AT).run();
}

let orderSeq = 0;
async function insertOrder(db, {
  method = "wechat_pay", status, ref = null, at,
}) {
  orderSeq += 1;
  await db.prepare(
    `INSERT INTO platform_payment_orders
       (payment_order_ref, payment_method, status,
        provider_order_ref, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(`ord-${orderSeq}`, method, status, ref, at, at).run();
}

const dayOf = (trends, day) =>
  trends.days.find((d) => d.beijing_day === day);

test("window: 30 Beijing days incl today, oldest first", () => {
  const w = opsTrendsWindow(AT);
  assert.equal(w.days.length, OPS_TRENDS_WINDOW_DAYS);
  assert.equal(w.days[0], "2026-12-02");
  assert.equal(w.days.at(-1), "2026-12-31");
  assert.equal(w.startIso, "2026-12-01T16:00:00.000Z");
  assert.equal(w.endIso, "2026-12-31T16:00:00.000Z");
  // Beijing midnight edge: UTC 16:00 is already the next day.
  assert.equal(
    opsTrendsWindow("2026-12-31T16:00:00.000Z").days.at(-1),
    "2027-01-01");
  assert.equal(
    opsTrendsWindow("2026-12-31T15:59:59.000Z").days.at(-1),
    "2026-12-31");
});

test("contract shape; no source rows -> nulls, zero counts",
  async (t) => {
    const db = await routeDb(t, {
      migrations: ["0043_metering_health.sql"],
    });
    const trends = await opsTrendsProjection(db, AT);
    assert.equal(trends.schemaVersion, 1);
    assert.equal(trends.generatedAt, AT);
    assert.equal(trends.window_days, 30);
    assert.equal(trends.days.length, 30);
    assert.deepEqual(Object.keys(trends.days[0]), [
      "beijing_day", "user_traffic_gb", "nic_traffic_gb",
      "payment_success_rate", "payment_attempts",
      "payment_successes", "latency_ms_avg", "packet_loss_rate",
      "latency_samples",
    ]);
    for (const day of trends.days) {
      assert.equal(day.user_traffic_gb, null);
      assert.equal(day.nic_traffic_gb, null);
      assert.equal(day.payment_success_rate, null);
      assert.equal(day.payment_attempts, 0);
      assert.equal(day.payment_successes, 0);
      // No latency collector exists: null + 0, never estimated.
      assert.equal(day.latency_ms_avg, null);
      assert.equal(day.packet_loss_rate, null);
      assert.equal(day.latency_samples, 0);
    }
  });

test("traffic: summed across nodes, missing day null, real 0 kept",
  async (t) => {
    const db = await routeDb(t, {
      migrations: ["0043_metering_health.sql"],
    });
    await insertRecon(db, {
      day: "2026-12-30", up: 10 * GB, down: 30 * GB,
      rx: 55 * GB, tx: 45 * GB,
    });
    await insertRecon(db, {
      day: "2026-12-30", node: "node-other",
      up: 1 * GB, down: 2 * GB, rx: 3 * GB, tx: 4 * GB,
    });
    // Genuine zero row stays 0, distinct from a missing day.
    await insertRecon(db, { day: "2026-12-29" });
    // Outside the window: must not leak in.
    await insertRecon(db, {
      day: "2026-12-01", up: 99 * GB, down: 99 * GB,
      rx: 99 * GB, tx: 99 * GB,
    });
    const trends = await opsTrendsProjection(db, AT);
    const d30 = dayOf(trends, "2026-12-30");
    assert.equal(d30.user_traffic_gb, 43);
    assert.equal(d30.nic_traffic_gb, 107);
    assert.equal(dayOf(trends, "2026-12-29").user_traffic_gb, 0);
    assert.equal(dayOf(trends, "2026-12-29").nic_traffic_gb, 0);
    assert.equal(dayOf(trends, "2026-12-28").user_traffic_gb, null);
    assert.equal(dayOf(trends, "2026-12-31").nic_traffic_gb, null);
  });

test("payment: QR-issuance caliber, Beijing bucketing, ignored out",
  async (t) => {
    const db = await routeDb(t);
    const on = (hh) => `2026-12-30T${hh}:00:00.000Z`;
    // Beijing 2026-12-30 successes: entry issued / past entry /
    // expired after a real provider ref (code was issued).
    await insertOrder(db, { status: "entry_ready", at: on("02") });
    await insertOrder(db, {
      method: "alipay", status: "credited", at: on("03"),
    });
    await insertOrder(db, {
      status: "expired", ref: "xsd-real-ref", at: on("04"),
    });
    // Failure: diag shape = issuance failed upstream.
    await insertOrder(db, {
      status: "failed_no_charge", ref: "diag-http502-x",
      at: on("05"),
    });
    // Ignored: no entry and no diag shape; other methods too.
    await insertOrder(db, { status: "expired", at: on("06") });
    await insertOrder(db, { status: "created", at: on("07") });
    await insertOrder(db, {
      method: "giftcard", status: "credited", at: on("08"),
    });
    // Beijing bucketing: UTC 2026-12-30 16:30 is Beijing 12-31.
    await insertOrder(db, {
      status: "entry_ready", at: "2026-12-30T16:30:00.000Z",
    });
    // Before the window (Beijing 2026-12-01): excluded.
    await insertOrder(db, {
      status: "entry_ready", at: "2026-11-30T20:00:00.000Z",
    });
    const trends = await opsTrendsProjection(db, AT);
    const d30 = dayOf(trends, "2026-12-30");
    assert.equal(d30.payment_attempts, 4);
    assert.equal(d30.payment_successes, 3);
    assert.equal(d30.payment_success_rate, 0.75);
    const d31 = dayOf(trends, "2026-12-31");
    assert.equal(d31.payment_attempts, 1);
    assert.equal(d31.payment_success_rate, 1);
    const quiet = dayOf(trends, "2026-12-29");
    assert.equal(quiet.payment_attempts, 0);
    assert.equal(quiet.payment_success_rate, null);
  });

test("pre-migration / broken source: full null series, no throw",
  async (t) => {
    // No reconciliation table, payment table present but empty.
    const db = await routeDb(t);
    const trends = await opsTrendsProjection(db, AT);
    assert.equal(trends.days.length, 30);
    assert.ok(trends.days.every(
      (d) => d.user_traffic_gb === null
        && d.payment_success_rate === null));
    // Totally broken db handle: still the whole skeleton.
    const broken = await opsTrendsProjection(
      { prepare() { throw new Error("down"); } }, AT);
    assert.equal(broken.schemaVersion, 1);
    assert.equal(broken.days.length, 30);
    assert.equal(broken.days[0].beijing_day, "2026-12-02");
    assert.ok(broken.days.every(
      (d) => d.payment_attempts === 0 && d.latency_samples === 0));
  });

test("source isolation: one table missing nulls only its fields",
  async (t) => {
    const db = await routeDb(t, {
      migrations: ["0043_metering_health.sql"],
    });
    await db.prepare("DROP TABLE platform_payment_orders").run();
    await insertRecon(db, {
      day: "2026-12-30", up: 5 * GB, down: 5 * GB,
      rx: 12 * GB, tx: 8 * GB,
    });
    const trends = await opsTrendsProjection(db, AT);
    assert.equal(dayOf(trends, "2026-12-30").user_traffic_gb, 10);
    assert.equal(dayOf(trends, "2026-12-30").nic_traffic_gb, 20);
    assert.equal(
      dayOf(trends, "2026-12-30").payment_success_rate, null);
  });

test("health ride-along: same gate, generatedAt matches lights",
  async (t) => {
    const db = await routeDb(t, {
      migrations: ["0043_metering_health.sql"],
    });
    await insertRecon(db, {
      day: "2026-12-31", up: 2 * GB, down: 3 * GB,
      rx: 6 * GB, tx: 4 * GB,
    });
    for (const who of ["ops", "node"]) {
      const res = await healthGet(db, who);
      assert.equal(res.status, 200);
      const health = await res.json();
      assert.ok(health.lights.payment);
      assert.equal(health.opsTrends.schemaVersion, 1);
      assert.equal(health.opsTrends.generatedAt, health.generatedAt);
      assert.equal(health.opsTrends.window_days, 30);
      assert.equal(health.opsTrends.days.length, 30);
      assert.equal(
        dayOf(health.opsTrends, "2026-12-31").user_traffic_gb, 5);
    }
    const denied = await healthGet(db, "plain");
    assert.equal(denied.status, 403);
    assert.equal("opsTrends" in await denied.json(), false);
  });

test("health pre-0043: lights stay, opsTrends null series",
  async (t) => {
    const db = await routeDb(t); // no reconciliation table
    const res = await healthGet(db, "ops");
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.ok(health.lights.payment);
    assert.equal(health.opsTrends.days.length, 30);
    assert.ok(health.opsTrends.days.every(
      (d) => d.user_traffic_gb === null
        && d.nic_traffic_gb === null));
  });
