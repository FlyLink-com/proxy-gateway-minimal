// Payment circuit breaker (batch 0, 2027-01-01): user-side
// automatic fail-closed per payment channel. Local Miniflare
// D1 only; createEntry is a stub -- no provider call, no
// payment, no production. Covers: open/close state machine
// (probe OR gateway opens; only 2 consecutive NEW probe oks
// close), stale fail-open, gateway never closes, catalog +
// order-path enforcement reads, idempotent ticks, the
// payment_circuit alert lifecycle (observe by default), and
// pre-0052 degradation.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  probeConsecutiveOksAfter, runPaymentProbeTick,
} from "../src/payment-probe.mjs";
import {
  CIRCUIT_CLOSE_OKS_REQUIRED, circuitOpenChannels,
  decideCircuitTransition, paymentCircuitHealth,
  updatePaymentCircuits,
} from "../src/payment-circuit.mjs";
import {
  handleRechargeOffers, projectRechargeOffers,
} from "../src/recharge-offer-projection.mjs";
import { formatOpsAlertText } from "../src/ops-alerts.mjs";

globalThis.crypto ??= webcrypto;

const T0 = Date.parse("2027-01-01T01:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60_000;

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function setup(t, { circuitTable = true } = {}) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "payment-circuit" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  await applyMigration(db, "0049_payment_probe.sql");
  if (circuitTable) {
    await applyMigration(db, "0052_payment_circuit.sql");
  }
  return db;
}

const okEntry = async () => ({ url: "https://www.xsd8866.com/x" });
const failWechat = async ({ paymentMethod }) => {
  if (paymentMethod === "wechat_pay") {
    throw Object.assign(new Error("x"), {
      code: "recharge_order_not_created",
      diagShape: "diag-provider-code400-x",
    });
  }
  return { url: "https://www.xsd8866.com/x" };
};
const failBoth = async () => {
  throw Object.assign(new Error("x"), {
    code: "recharge_order_not_created",
    diagShape: "diag-provider-code400-x",
  });
};

async function circuitRow(db, channel) {
  return db.prepare(
    `SELECT * FROM platform_payment_circuit_state WHERE channel = ?`,
  ).bind(channel).first();
}
async function circuitEvents(db) {
  return db.prepare(
    `SELECT * FROM platform_payment_circuit_events
      ORDER BY created_at, event_ref`,
  ).all().then((r) => r.results);
}
async function openAlerts(db, kind) {
  return db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE kind = ? AND state IN ('firing','acked')
      ORDER BY alert_key`,
  ).bind(kind).all().then((r) => r.results);
}

test("state machine: open needs a firing signal, close needs 2 new probe oks", () => {
  const base = {
    state: "closed", probeFiring: false, gatewayFiring: false,
    newProbeOks: 0,
  };
  assert.deepEqual(decideCircuitTransition(base),
    { action: "none" });
  assert.deepEqual(
    decideCircuitTransition({ ...base, probeFiring: true }),
    { action: "open", sourceKind: "payment_probe" });
  assert.deepEqual(
    decideCircuitTransition({ ...base, gatewayFiring: true }),
    { action: "open", sourceKind: "payment_gateway" });
  // Probe source wins the label when both fire.
  assert.deepEqual(
    decideCircuitTransition({
      ...base, probeFiring: true, gatewayFiring: true,
    }),
    { action: "open", sourceKind: "payment_probe" });
  const open = { ...base, state: "open" };
  assert.deepEqual(decideCircuitTransition(open),
    { action: "none" });
  assert.deepEqual(
    decideCircuitTransition({
      ...open, newProbeOks: CIRCUIT_CLOSE_OKS_REQUIRED - 1,
    }),
    { action: "none" });
  assert.deepEqual(
    decideCircuitTransition({
      ...open, newProbeOks: CIRCUIT_CLOSE_OKS_REQUIRED,
    }),
    { action: "close", sourceKind: "payment_probe" });
  // Gateway firing does not hold an otherwise-proven recovery
  // shut, and gateway recovery alone never closes.
  assert.deepEqual(
    decideCircuitTransition({
      ...open, gatewayFiring: true,
      newProbeOks: CIRCUIT_CLOSE_OKS_REQUIRED,
    }),
    { action: "close", sourceKind: "payment_probe" });
});

test("probeConsecutiveOksAfter counts only new oks, fail breaks, slots dedupe", () => {
  const rows = [
    { outcome: "ok", slot_key: "s3", completed_at: iso(T0 + 90 * MIN) },
    { outcome: "ok", slot_key: "s2", completed_at: iso(T0 + 60 * MIN) },
    { outcome: "fail", slot_key: "s1", completed_at: iso(T0 + 30 * MIN) },
    { outcome: "ok", slot_key: "s0", completed_at: iso(T0) },
  ];
  // Opened before s1: newest run is ok, ok, then fail stops it.
  assert.equal(probeConsecutiveOksAfter(rows, T0 - MIN), 2);
  // Opened after the fail: only the two newer oks exist after it.
  assert.equal(probeConsecutiveOksAfter(rows, T0 + 45 * MIN), 2);
  // Opened after s2: only s3 counts.
  assert.equal(probeConsecutiveOksAfter(rows, T0 + 75 * MIN), 1);
  // Duplicate slot rows count once (newest wins).
  const dup = [
    { outcome: "ok", slot_key: "s2", completed_at: iso(T0 + 60 * MIN) },
    { outcome: "ok", slot_key: "s2", completed_at: iso(T0 + 60 * MIN) },
    { outcome: "ok", slot_key: "s1", completed_at: iso(T0 + 30 * MIN) },
  ];
  assert.equal(probeConsecutiveOksAfter(dup, T0 - MIN), 2);
  // Non-samples neither count nor break the run.
  const mixed = [
    { outcome: "skipped", slot_key: "s3", completed_at: null, created_at: iso(T0 + 90 * MIN) },
    { outcome: "ok", slot_key: "s2", completed_at: iso(T0 + 60 * MIN) },
    { outcome: "ok", slot_key: "s1", completed_at: iso(T0 + 30 * MIN) },
  ];
  assert.equal(probeConsecutiveOksAfter(mixed, T0 - MIN), 2);
});

test("probe firing opens the circuit; 2 new oks close it; trail is complete", async (t) => {
  const db = await setup(t);
  // First failed slot: below threshold, no circuit.
  await runPaymentProbeTick({ db, now: T0, createEntry: failWechat });
  assert.equal(await circuitRow(db, "wechat_pay"), null);
  // Second consecutive failed slot: circuit opens for wechat only.
  const r2 = await runPaymentProbeTick({
    db, now: T0 + 31 * MIN, createEntry: failWechat,
  });
  assert.deepEqual(r2.circuits.transitions, [
    { channel: "wechat_pay", action: "open", sourceKind: "payment_probe" },
  ]);
  const wx = await circuitRow(db, "wechat_pay");
  assert.equal(wx.state, "open");
  assert.equal(wx.opened_source_kind, "payment_probe");
  assert.equal(await circuitRow(db, "alipay"), null);
  assert.deepEqual([...await circuitOpenChannels(db)], ["wechat_pay"]);
  // Circuit alert exists, single channel P2, observed by default.
  let alerts = await openAlerts(db, "payment_circuit");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alert_key, "payment_circuit:wechat_pay");
  assert.equal(alerts[0].severity, "P2");
  const payload = JSON.parse(alerts[0].payload_json);
  assert.equal(payload.observe, true);
  assert.match(formatOpsAlertText(alerts[0]), /熔断/);
  // One new ok: NOT enough to close.
  await runPaymentProbeTick({
    db, now: T0 + 62 * MIN, createEntry: okEntry,
  });
  assert.equal((await circuitRow(db, "wechat_pay")).state, "open");
  // Second consecutive new ok: closes, alert resolves.
  const r4 = await runPaymentProbeTick({
    db, now: T0 + 93 * MIN, createEntry: okEntry,
  });
  assert.deepEqual(r4.circuits.transitions, [
    { channel: "wechat_pay", action: "close", sourceKind: "payment_probe" },
  ]);
  const closed = await circuitRow(db, "wechat_pay");
  assert.equal(closed.state, "closed");
  assert.ok(closed.closed_at);
  assert.equal(closed.close_source, "payment_probe");
  alerts = await openAlerts(db, "payment_circuit");
  assert.equal(alerts.length, 0);
  // Full trail: opened then closed, nothing else.
  const events = await circuitEvents(db);
  assert.deepEqual(events.map((e) => [e.channel, e.action, e.source_kind]), [
    ["wechat_pay", "opened", "payment_probe"],
    ["wechat_pay", "closed", "payment_probe"],
  ]);
});

test("idempotent: steady-state ticks write no events and no duplicate alerts", async (t) => {
  const db = await setup(t);
  await runPaymentProbeTick({ db, now: T0, createEntry: failWechat });
  await runPaymentProbeTick({
    db, now: T0 + 31 * MIN, createEntry: failWechat,
  });
  // More failing ticks while open: no new transitions/events.
  await runPaymentProbeTick({
    db, now: T0 + 62 * MIN, createEntry: failWechat,
  });
  const again = await updatePaymentCircuits({
    db, now: new Date(T0 + 63 * MIN), probeVerdicts: {},
  });
  assert.deepEqual(again.transitions, []);
  assert.equal((await circuitEvents(db)).length, 1);
  assert.equal((await openAlerts(db, "payment_circuit")).length, 1);
});

test("gateway firing opens; gateway recovery never closes; probe oks do", async (t) => {
  const db = await setup(t);
  // An open real-order alert for alipay, no probe samples at all.
  await db.prepare(
    `INSERT INTO platform_ops_alerts
       (id, alert_key, kind, subject_ref, severity, state,
        first_fired_at, payload_json)
     VALUES ('a1', 'payment_gateway:alipay', 'payment_gateway',
             'payment:alipay', 'P1', 'firing', ?, '{}')`,
  ).bind(iso(T0)).run();
  const r = await updatePaymentCircuits({
    db, now: new Date(T0 + MIN), probeVerdicts: {},
  });
  assert.deepEqual(r.transitions, [
    { channel: "alipay", action: "open", sourceKind: "payment_gateway" },
  ]);
  // Gateway alert resolves (operator-side view) -- circuit
  // must NOT close: only probe successes close.
  await db.prepare(
    `UPDATE platform_ops_alerts SET state = 'resolved'
      WHERE alert_key = 'payment_gateway:alipay'`,
  ).run();
  const still = await updatePaymentCircuits({
    db, now: new Date(T0 + 2 * MIN), probeVerdicts: {},
  });
  assert.deepEqual(still.transitions, []);
  assert.equal((await circuitRow(db, "alipay")).state, "open");
  // Two new probe ok samples after opening close it.
  for (const [i, at] of [3, 33].entries()) {
    await db.prepare(
      `INSERT INTO platform_payment_probes
         (probe_ref, channel, amount_minor, outcome, slot_key,
          planned_at, attempted_at, completed_at, created_at)
       VALUES (?, 'alipay', 1000, 'ok', ?, ?, ?, ?, ?)`,
    ).bind(`probe_test_${i}`, `alipay:test${i}`, iso(T0 + at * MIN),
      iso(T0 + at * MIN), iso(T0 + at * MIN), iso(T0 + at * MIN)).run();
  }
  const closed = await updatePaymentCircuits({
    db, now: new Date(T0 + 34 * MIN), probeVerdicts: {},
  });
  assert.deepEqual(closed.transitions, [
    { channel: "alipay", action: "close", sourceKind: "payment_probe" },
  ]);
});

test("stale probe evidence never opens a circuit (fail-open)", async (t) => {
  const db = await setup(t);
  // Only evidence is a 49h-old ok: verdict is stale, not firing.
  await db.prepare(
    `INSERT INTO platform_payment_probes
       (probe_ref, channel, amount_minor, outcome, slot_key,
        planned_at, attempted_at, completed_at, created_at)
     VALUES ('probe_old', 'wechat_pay', 3000, 'ok', 'wechat_pay:old',
             ?, ?, ?, ?)`,
  ).bind(iso(T0 - 49 * 3600_000), iso(T0 - 49 * 3600_000),
    iso(T0 - 49 * 3600_000), iso(T0 - 49 * 3600_000)).run();
  const r = await runPaymentProbeTick({
    db, now: T0, createEntry: undefined,
  });
  assert.deepEqual(r.circuits.transitions, []);
  assert.equal(await circuitRow(db, "wechat_pay"), null);
  assert.equal((await openAlerts(db, "payment_circuit")).length, 0);
});

test("stale FAIL evidence never opens a circuit either (review P1)", async (t) => {
  const db = await setup(t);
  // Two failed slots from >48h ago: the raw verdict still
  // reports firing (consecutive-failure math) but the evidence
  // is stale -- opening on it would be unrecoverable, because
  // the closing source is the same dead probe chain.
  for (const [i, at] of [0, 30].entries()) {
    await db.prepare(
      `INSERT INTO platform_payment_probes
         (probe_ref, channel, amount_minor, outcome, diag_shape,
          slot_key, planned_at, attempted_at, completed_at,
          created_at)
       VALUES (?, 'wechat_pay', 3000, 'fail', 'diag-old',
               ?, ?, ?, ?, ?)`,
    ).bind(`probe_stale_${i}`, `wechat_pay:stale${i}`,
      iso(T0 - 49 * 3600_000 + at * MIN),
      iso(T0 - 49 * 3600_000 + at * MIN),
      iso(T0 - 49 * 3600_000 + at * MIN),
      iso(T0 - 49 * 3600_000 + at * MIN)).run();
  }
  const { evaluatePaymentProbeAlerts } =
    await import("../src/payment-probe.mjs");
  const { verdicts } = await evaluatePaymentProbeAlerts({
    db, now: new Date(T0),
  });
  // Precondition: raw verdict really is firing AND stale.
  assert.equal(verdicts.wechat_pay.firing, true);
  assert.equal(verdicts.wechat_pay.stale, true);
  const r = await updatePaymentCircuits({
    db, now: new Date(T0), probeVerdicts: verdicts,
  });
  assert.deepEqual(r.transitions, []);
  assert.equal(await circuitRow(db, "wechat_pay"), null);
  // But the same stale channel still opens on direct gateway
  // evidence (gateway is not stale-guarded).
  await db.prepare(
    `INSERT INTO platform_ops_alerts
       (id, alert_key, kind, subject_ref, severity, state,
        first_fired_at, payload_json)
     VALUES ('a9', 'payment_gateway:wechat_pay', 'payment_gateway',
             'payment:wechat_pay', 'P1', 'firing', ?, '{}')`,
  ).bind(iso(T0)).run();
  const r2 = await updatePaymentCircuits({
    db, now: new Date(T0 + MIN), probeVerdicts: verdicts,
  });
  assert.deepEqual(r2.transitions, [
    { channel: "wechat_pay", action: "open", sourceKind: "payment_gateway" },
  ]);
});

test("both channels open merge into one P1 circuit alert", async (t) => {
  const db = await setup(t);
  await runPaymentProbeTick({ db, now: T0, createEntry: failBoth });
  await runPaymentProbeTick({
    db, now: T0 + 31 * MIN, createEntry: failBoth,
  });
  const alerts = await openAlerts(db, "payment_circuit");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alert_key, "payment_circuit:both");
  assert.equal(alerts[0].severity, "P1");
  assert.deepEqual(
    [...await circuitOpenChannels(db)].sort(),
    ["alipay", "wechat_pay"]);
});

test("catalog projection drops open channels; offers handler reads state fail-open", async (t) => {
  const catalog = JSON.stringify([
    { offerRef: "coins-10", coinUnits: 10, currency: "CNY", amountMinor: 1000, provider: "xsd" },
    { offerRef: "coins-30", coinUnits: 30, currency: "CNY", amountMinor: 3000, provider: "xsd" },
  ]);
  const projected = projectRechargeOffers(catalog, {
    excludedChannels: new Set(["wechat_pay"]),
  });
  assert.deepEqual(projected.find((o) => o.offerRef === "coins-30")
    .paymentMethods, ["alipay"]);
  const both = projectRechargeOffers(catalog, {
    excludedChannels: new Set(["wechat_pay", "alipay"]),
  });
  assert.deepEqual(both.find((o) => o.offerRef === "coins-30")
    .paymentMethods, []);
  // Handler against a live state table: open wechat circuit
  // is reflected; the other channel stays.
  const db = await setup(t);
  await db.prepare(
    `INSERT INTO platform_payment_circuit_state
       (channel, state, opened_at, opened_source_kind, updated_at)
     VALUES ('wechat_pay', 'open', ?, 'payment_probe', ?)`,
  ).bind(iso(T0), iso(T0)).run();
  const env = { CONTROL_DB: db, RECHARGE_OFFER_CATALOG_JSON: catalog };
  const res = await handleRechargeOffers(
    new Request("https://x/v1/recharge/offers"), env);
  const body = await res.json();
  assert.deepEqual(body.offers.find((o) => o.offerRef === "coins-30")
    .paymentMethods, ["alipay"]);
  const health = await paymentCircuitHealth(db);
  assert.equal(health.collected, true);
  assert.equal(health.channels.wechat_pay.circuitOpen, true);
  assert.equal(health.channels.alipay.circuitOpen, false);
});

test("pre-0052 degradation: reads fail open, tick records storageError, health not_collected", async (t) => {
  const db = await setup(t, { circuitTable: false });
  assert.deepEqual([...await circuitOpenChannels(db)], []);
  const health = await paymentCircuitHealth(db);
  assert.equal(health.collected, false);
  assert.equal(health.reason, "not_collected");
  const r = await updatePaymentCircuits({
    db, now: new Date(T0), probeVerdicts: {},
  });
  assert.equal(r.storageError, true);
  assert.deepEqual(r.transitions, []);
  // Offers still answer with the full catalog.
  const catalog = JSON.stringify([
    { offerRef: "coins-30", coinUnits: 30, currency: "CNY", amountMinor: 3000, provider: "xsd" },
  ]);
  const res = await handleRechargeOffers(
    new Request("https://x/v1/recharge/offers"),
    { CONTROL_DB: db, RECHARGE_OFFER_CATALOG_JSON: catalog });
  const body = await res.json();
  assert.deepEqual(body.offers[0].paymentMethods,
    ["alipay", "wechat_pay"]);
});
