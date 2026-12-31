// Payment probe (2026-12-31): backend XSD entry-creation probe.
// Local Miniflare D1 only; createEntry is a stub -- no provider
// call, no payment, no production. Covers: minimum amounts,
// code_url discarded, throttle, isolation from orders/revenue
// calibers, alert fire/merge/recover via existing reconcile,
// probe health + callback latency separation, pre-0049 degrade.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  callbackLatencyStats, evaluatePaymentProbeAlerts,
  paymentProbeHealth, probeChannelVerdict, probeIntervalMs,
  runPaymentProbeOnce, runPaymentProbeTick,
} from "../src/payment-probe.mjs";
import { ackOpsAlert, formatOpsAlertText } from "../src/ops-alerts.mjs";
import { paymentChannelHealth } from "../src/ops-alert-evaluators.mjs";

globalThis.crypto ??= webcrypto;

const T0 = Date.parse("2026-12-31T01:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function setup(t, { probeTable = true } = {}) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "payment-probe" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  if (probeTable) await applyMigration(db, "0049_payment_probe.sql");
  await db.batch([
    `CREATE TABLE platform_payment_orders (
       payment_order_ref TEXT PRIMARY KEY, account_id TEXT,
       payment_method TEXT, status TEXT, provider_order_ref TEXT,
       amount_minor INTEGER, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE platform_payment_receipts (
       receipt_ref TEXT PRIMARY KEY, payment_order_ref TEXT,
       receipt_type TEXT, canonical_state TEXT, accepted_at TEXT)`,
  ].map((s) => db.prepare(s)));
  return db;
}

const okEntry = (calls) => async (args) => {
  calls.push(args);
  return { url: "https://www.xsd8866.com/secret-entry-token" };
};
const failEntry = (calls) => async (args) => {
  calls.push(args);
  throw Object.assign(new Error("recharge_order_not_created"), {
    code: "recharge_order_not_created",
    diagShape: "diag-provider-code400-https-www.xsd8866.com-x-qnone-len0-enone",
  });
};

test("probe uses minimum amounts and discards the entry URL", async (t) => {
  const db = await setup(t);
  const calls = [];
  const wx = await runPaymentProbeOnce({
    db, now: T0, channel: "wechat_pay", createEntry: okEntry(calls),
  });
  const ali = await runPaymentProbeOnce({
    db, now: T0, channel: "alipay", createEntry: okEntry(calls),
  });
  assert.equal(wx.outcome, "ok");
  assert.equal(ali.outcome, "ok");
  assert.deepEqual(calls.map((c) => [c.paymentMethod, c.amountMinor]),
    [["wechat_pay", 3000], ["alipay", 1000]]);
  assert.ok(calls.every((c) => c.paymentOrderRef.startsWith("probe_")));
  const { results } = await db.prepare(
    "SELECT * FROM platform_payment_probes").all();
  assert.equal(results.length, 2);
  assert.ok(!JSON.stringify(results).includes("secret-entry-token"));
  // Isolation: zero order rows created by probing.
  const orders = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_payment_orders").first();
  assert.equal(orders.n, 0);
});

test("probe throttles per channel and clamps interval", async (t) => {
  const db = await setup(t);
  const calls = [];
  await runPaymentProbeOnce({
    db, now: T0, channel: "alipay", createEntry: okEntry(calls),
  });
  const again = await runPaymentProbeOnce({
    db, now: T0 + 10 * 60_000, channel: "alipay",
    createEntry: okEntry(calls),
  });
  assert.equal(again.skipped, "throttled");
  assert.equal(calls.length, 1);
  const later = await runPaymentProbeOnce({
    db, now: T0 + 31 * 60_000, channel: "alipay",
    createEntry: okEntry(calls),
  });
  assert.equal(later.outcome, "ok");
  assert.equal(probeIntervalMs({}), 30 * 60_000);
  assert.equal(probeIntervalMs(
    { PAYMENT_PROBE_INTERVAL_MINUTES: "1" }), 15 * 60_000);
  assert.equal(probeIntervalMs(
    { PAYMENT_PROBE_INTERVAL_MINUTES: "9999" }), 360 * 60_000);
});

test("unconfigured XSD records a skipped slot (no fake outage)", async (t) => {
  const db = await setup(t);
  const r = await runPaymentProbeOnce({
    db, now: T0, channel: "alipay", createEntry: null,
  });
  assert.equal(r.skipped, "xsd_not_configured");
  const rows = await db.prepare(
    "SELECT * FROM platform_payment_probes").all()
    .then((x) => x.results);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "skipped");
  assert.equal(rows[0].skip_reason, "xsd_not_configured");
  assert.ok(rows[0].planned_at);
  assert.equal(rows[0].attempted_at, null);
  // No valid sample: health says not_configured, never ok/firing.
  const probes = await paymentProbeHealth(db, new Date(T0));
  assert.equal(probes.channels.alipay.state, "not_configured");
  assert.equal(probes.channels.alipay.last24h.attempts, 0);
});

test("two consecutive failures fire P1, both channels merge P0, success recovers", async (t) => {
  const db = await setup(t);
  const calls = [];
  // One failure: no alert yet.
  await runPaymentProbeTick({
    db, now: T0, createEntry: failEntry(calls),
  });
  let open = await db.prepare(
    `SELECT * FROM platform_ops_alerts WHERE state IN ('firing','acked')`)
    .all().then((r) => r.results);
  assert.equal(open.length, 0);
  // Second consecutive failure both channels: one merged P0.
  await runPaymentProbeTick({
    db, now: T0 + 31 * 60_000, createEntry: failEntry(calls),
  });
  open = await db.prepare(
    `SELECT * FROM platform_ops_alerts WHERE state IN ('firing','acked')`)
    .all().then((r) => r.results);
  assert.equal(open.length, 1);
  assert.equal(open[0].alert_key, "payment_probe:both");
  assert.equal(open[0].kind, "payment_probe");
  assert.equal(open[0].severity, "P0");
  const text = formatOpsAlertText(open[0]);
  assert.match(text, /支付探针/);
  assert.match(text, /只出码不付款/);
  // Recovery: next probes succeed -> resolved with notice path.
  await runPaymentProbeTick({
    db, now: T0 + 62 * 60_000, createEntry: okEntry(calls),
  });
  open = await db.prepare(
    `SELECT * FROM platform_ops_alerts WHERE state IN ('firing','acked')`)
    .all().then((r) => r.results);
  assert.equal(open.length, 0);
});

test("single-channel probe failure is P1 and never touches real-order caliber", async (t) => {
  const db = await setup(t);
  // Real orders: one healthy alipay order.
  await db.prepare(
    `INSERT INTO platform_payment_orders VALUES
     ('payorder_real','acct1','alipay','entry_ready',NULL,1000,?,?)`,
  ).bind(iso(T0), iso(T0)).run();
  const mixed = async ({ paymentMethod }) => {
    if (paymentMethod === "wechat_pay") {
      throw Object.assign(new Error("x"), {
        code: "recharge_order_not_created",
        diagShape: "diag-fetch-none-none-none-qnone-len0-enone",
      });
    }
    return { url: "https://www.xsd8866.com/x" };
  };
  await runPaymentProbeTick({ db, now: T0, createEntry: mixed });
  await runPaymentProbeTick({
    db, now: T0 + 31 * 60_000, createEntry: mixed,
  });
  const open = await db.prepare(
    `SELECT * FROM platform_ops_alerts WHERE state IN ('firing','acked')`)
    .all().then((r) => r.results);
  assert.equal(open.length, 1);
  assert.equal(open[0].alert_key, "payment_probe:wechat_pay");
  assert.equal(open[0].severity, "P1");
  // Real-order health unchanged by probe failures.
  const channels = await paymentChannelHealth(db, new Date(T0 + 3600_000));
  assert.equal(channels.alipay.last24h.successes, 1);
  assert.equal(channels.wechat_pay.last24h.samples, 0);
  // Probe health is its own caliber.
  const probes = await paymentProbeHealth(db, new Date(T0 + 3600_000));
  assert.equal(probes.collected, true);
  assert.equal(probes.channels.wechat_pay.state, "firing");
  assert.equal(probes.channels.wechat_pay.last24h.fail, 2);
  assert.equal(probes.channels.alipay.state, "ok");
});

test("callback latency: real orders only, median/p95 per channel", async (t) => {
  const db = await setup(t);
  const seed = async (ref, channel, entryMs, callbackMs) => {
    await db.batch([
      db.prepare(`INSERT INTO platform_payment_orders VALUES
        (?, 'acct1', ?, 'credited', 'prov', 1000, ?, ?)`)
        .bind(ref, channel, iso(entryMs), iso(callbackMs)),
      db.prepare(`INSERT INTO platform_payment_receipts VALUES
        (?, ?, 'create', 'entry_ready', ?)`)
        .bind(ref + "_c", ref, iso(entryMs)),
      db.prepare(`INSERT INTO platform_payment_receipts VALUES
        (?, ?, 'callback', 'payment_succeeded', ?)`)
        .bind(ref + "_cb", ref, iso(callbackMs)),
    ]);
  };
  await seed("o1", "alipay", T0, T0 + 60_000);
  await seed("o2", "alipay", T0, T0 + 120_000);
  await seed("o3", "alipay", T0, T0 + 600_000);
  await seed("o4", "wechat_pay", T0, T0 + 30_000);
  const stats = await callbackLatencyStats(db, new Date(T0 + 3600_000));
  assert.equal(stats.collected, true);
  assert.equal(stats.includesUserPaymentTime, true);
  assert.equal(stats.channels.alipay.samples, 3);
  assert.equal(stats.channels.alipay.medianMs, 120_000);
  assert.equal(stats.channels.alipay.maxMs, 600_000);
  assert.equal(stats.channels.wechat_pay.medianMs, 30_000);
});

test("pre-0049 degrade: health blocks report not_collected", async (t) => {
  const db = await setup(t, { probeTable: false });
  const probes = await paymentProbeHealth(db, new Date(T0));
  assert.equal(probes.collected, false);
  assert.equal(probes.reason, "not_collected");
});

test("probeChannelVerdict pure rule", () => {
  const row = (outcome, at) => ({
    outcome, created_at: iso(at), diag_shape: null,
    slot_key: `slot:${at}`,
  });
  assert.equal(probeChannelVerdict([]).firing, false);
  assert.equal(probeChannelVerdict([row("fail", T0)]).firing, false);
  assert.equal(probeChannelVerdict(
    [row("fail", T0), row("fail", T0 - 1)]).firing, true);
  assert.equal(probeChannelVerdict(
    [row("ok", T0), row("fail", T0 - 1), row("fail", T0 - 2)]).firing,
  false);
});

test("evaluatePaymentProbeAlerts with no probes desires nothing", async (t) => {
  const db = await setup(t);
  const r = await evaluatePaymentProbeAlerts({ db, now: T0 });
  assert.equal(r.verdicts.alipay.firing, false);
  const open = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_ops_alerts
      WHERE state IN ('firing','acked')`).first();
  assert.equal(open.n, 0);
});

// ---- review remediation regressions (2026-12-31) -----------------
const TG_ENV = {
  OPS_ALERT_CHANNEL: "telegram",
  OPS_ALERT_TELEGRAM_BOT_TOKEN: "test-token",
  OPS_ALERT_TELEGRAM_CHAT_ID: "12345",
  OPS_ALERT_ADMIN_URL: "https://admin.example.test/ops-alerts",
};
function telegramCapture() {
  const sent = [];
  return {
    sent,
    fetchFn: async (url, init) => {
      sent.push(JSON.parse(init.body).text);
      return { ok: true };
    },
  };
}
const openAlerts = (db) => db.prepare(
  `SELECT * FROM platform_ops_alerts
    WHERE state IN ('firing','acked') ORDER BY alert_key`)
  .all().then((r) => r.results);

test("concurrent same-slot probes: one provider call, one sample", async (t) => {
  const db = await setup(t);
  let calls = 0;
  const slowFail = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 30));
    throw Object.assign(new Error("x"), {
      code: "recharge_order_not_created",
      diagShape: "diag-fetch-none-none-none-qnone-len0-enone",
    });
  };
  const [a, b] = await Promise.all([
    runPaymentProbeOnce({ db, now: T0, channel: "alipay", createEntry: slowFail }),
    runPaymentProbeOnce({ db, now: T0 + 60_000, channel: "alipay", createEntry: slowFail }),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual([a.outcome ?? a.skipped, b.outcome ?? b.skipped].sort(),
    ["claimed_by_other", "fail"].sort());
  const rows = await db.prepare(
    "SELECT * FROM platform_payment_probes").all().then((r) => r.results);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "fail");
  // One slot failure never fires: same round is not two rounds.
  await evaluatePaymentProbeAlerts({ db, now: T0 + 120_000 });
  assert.equal((await openAlerts(db)).length, 0);
});

test("verdict dedupes duplicate slots and ignores unknown/skipped", () => {
  const row = (outcome, at, slot) => ({
    outcome, created_at: iso(at), completed_at: iso(at),
    diag_shape: null, slot_key: slot,
  });
  // Same slot twice = one round, no fire.
  assert.equal(probeChannelVerdict([
    row("fail", T0, "s1"), row("fail", T0 - 1000, "s1"),
  ], new Date(T0)).firing, false);
  // Unknown between two distinct-slot fails: unknown counts as
  // neither success nor a failure round; two valid fails fire.
  const v = probeChannelVerdict([
    row("fail", T0, "s3"), row("unknown", T0 - 1000, "s2"),
    row("fail", T0 - 2000, "s1"),
  ], new Date(T0));
  assert.equal(v.consecutiveFailures, 2);
  assert.equal(v.firing, true);
  // Unknown alone never proves recovery or failure.
  const u = probeChannelVerdict([row("unknown", T0, "s1")], new Date(T0));
  assert.equal(u.firing, false);
  assert.equal(u.lastOkAt, null);
  assert.equal(u.stale, true);
});

test("provider called but record lost: outcome unknown, not counted", async (t) => {
  const db = await setup(t);
  // Simulate the claim row vanishing during the provider call.
  const vanishing = async () => {
    await db.prepare("DELETE FROM platform_payment_probes").run();
    throw Object.assign(new Error("x"), {
      code: "recharge_order_not_created",
      diagShape: "diag-fetch-none-none-none-qnone-len0-enone",
    });
  };
  const r = await runPaymentProbeOnce({
    db, now: T0, channel: "alipay", createEntry: vanishing,
  });
  assert.equal(r.outcome, "unknown");
  assert.equal(r.providerOutcome, "fail");
  await evaluatePaymentProbeAlerts({ db, now: T0 + 60_000 });
  assert.equal((await openAlerts(db)).length, 0);
  const probes = await paymentProbeHealth(db, new Date(T0 + 60_000));
  assert.equal(probes.channels.alipay.state, "unknown");
});

test("concurrent evaluates send the dual P0 exactly once", async (t) => {
  const db = await setup(t);
  const calls = [];
  await runPaymentProbeTick({ db, now: T0, createEntry: failEntry(calls) });
  // Second slot fails via direct probes, then race the evaluates.
  await runPaymentProbeOnce({
    db, now: T0 + 31 * 60_000, channel: "wechat_pay",
    createEntry: failEntry(calls),
  });
  await runPaymentProbeOnce({
    db, now: T0 + 31 * 60_000, channel: "alipay",
    createEntry: failEntry(calls),
  });
  const tg = telegramCapture();
  await Promise.all([
    evaluatePaymentProbeAlerts({
      db, env: TG_ENV, now: T0 + 32 * 60_000, fetchFn: tg.fetchFn }),
    evaluatePaymentProbeAlerts({
      db, env: TG_ENV, now: T0 + 32 * 60_000, fetchFn: tg.fetchFn }),
  ]);
  const open = await openAlerts(db);
  assert.equal(open.length, 1);
  assert.equal(open[0].severity, "P0");
  assert.equal(tg.sent.length, 1);
  assert.match(tg.sent[0], /P0 支付探针/);
});

test("acked single P1 expanding to dual P0 re-notifies; downgrade keeps ack", async (t) => {
  const db = await setup(t);
  const tg = telegramCapture();
  const mixed = (wxFail, aliFail) => async ({ paymentMethod }) => {
    if ((paymentMethod === "wechat_pay" && wxFail)
        || (paymentMethod === "alipay" && aliFail)) {
      throw Object.assign(new Error("x"), {
        code: "recharge_order_not_created",
        diagShape: "diag-fetch-none-none-none-qnone-len0-enone",
      });
    }
    return { url: "https://www.xsd8866.com/x" };
  };
  const tick = (min, fn) => runPaymentProbeTick({
    db, env: TG_ENV, now: T0 + min * 60_000, createEntry: fn,
    fetchFn: tg.fetchFn,
  });
  await tick(0, mixed(true, false));
  await tick(31, mixed(true, false)); // wechat P1 fires + notifies
  let open = await openAlerts(db);
  assert.equal(open.length, 1);
  assert.equal(open[0].alert_key, "payment_probe:wechat_pay");
  assert.equal(tg.sent.length, 1);
  const acked = await ackOpsAlert({
    db, alertId: open[0].id, ackedBy: "yi", now: T0 + 35 * 60_000,
  });
  assert.equal(acked.state, "acked");
  const ackPayload = JSON.parse(acked.payload_json);
  assert.equal(ackPayload.ack.severity, "P1");
  assert.deepEqual(ackPayload.ack.channels, ["wechat_pay"]);
  // Alipay now fails twice too: scope expands to dual P0. The
  // old P1/wechat confirmation must not suppress the P0 notice.
  await tick(62, mixed(true, true));
  await tick(93, mixed(true, true));
  open = await openAlerts(db);
  assert.equal(open.length, 1);
  assert.equal(open[0].alert_key, "payment_probe:both");
  assert.equal(open[0].severity, "P0");
  assert.equal(open[0].state, "firing");
  assert.equal(tg.sent.length, 2);
  assert.match(tg.sent[1], /P0 支付探针/);
  const bothPayload = JSON.parse(open[0].payload_json);
  assert.equal(bothPayload.ackHistory.length, 1);
  assert.equal(bothPayload.escalatedFromAck.severity, "P1");
  // Ack the P0, then alipay recovers: downgrade to wechat P1
  // keeps the confirmation, no fresh notification.
  await ackOpsAlert({
    db, alertId: open[0].id, ackedBy: "yi", now: T0 + 100 * 60_000,
  });
  await tick(124, mixed(true, false));
  open = await openAlerts(db);
  assert.equal(open.length, 1);
  assert.equal(open[0].alert_key, "payment_probe:wechat_pay");
  assert.equal(open[0].severity, "P1");
  assert.equal(open[0].state, "acked");
  assert.equal(open[0].acked_by, "yi");
  assert.equal(tg.sent.length, 2);
  const singlePayload = JSON.parse(open[0].payload_json);
  assert.equal(singlePayload.ack.severity, "P0");
  assert.deepEqual(singlePayload.ack.channels, ["wechat_pay", "alipay"]);
});

test("stale / unconfigured / pruned evidence never resolves an open alert", async (t) => {
  const db = await setup(t);
  const tg = telegramCapture();
  const calls = [];
  await runPaymentProbeTick({
    db, env: TG_ENV, now: T0, createEntry: failEntry(calls),
    fetchFn: tg.fetchFn,
  });
  await runPaymentProbeTick({
    db, env: TG_ENV, now: T0 + 31 * 60_000,
    createEntry: failEntry(calls), fetchFn: tg.fetchFn,
  });
  assert.equal((await openAlerts(db)).length, 1); // dual P0
  assert.equal(tg.sent.length, 1);
  // 49h later, XSD unconfigured: skipped slots, alert held open,
  // health stale/not_configured -- never ok, never resolved.
  const later = T0 + 49 * 3600_000;
  await runPaymentProbeTick({
    db, env: TG_ENV, now: later, createEntry: null, fetchFn: tg.fetchFn,
  });
  let open = await openAlerts(db);
  assert.equal(open.length, 1);
  assert.equal(open[0].alert_key, "payment_probe:both");
  const probes = await paymentProbeHealth(db, new Date(later));
  assert.equal(probes.channels.alipay.state, "firing");
  assert.equal(probes.channels.alipay.freshness, "stale");
  // Prune everything (simulate retention wiping samples), then
  // evaluate with no samples at all: still held, no recovery.
  await db.prepare("DELETE FROM platform_payment_probes").run();
  const r = await evaluatePaymentProbeAlerts({
    db, env: TG_ENV, now: later + 3600_000, fetchFn: tg.fetchFn,
  });
  assert.deepEqual(r.held.sort(), ["alipay", "wechat_pay"]);
  open = await openAlerts(db);
  assert.equal(open.length, 1);
  // No recovery notice was sent at any point.
  assert.ok(!tg.sent.some((text) => /已恢复/.test(text)));
  // Only a new valid success resolves it.
  await runPaymentProbeTick({
    db, env: TG_ENV, now: later + 2 * 3600_000,
    createEntry: okEntry(calls), fetchFn: tg.fetchFn,
  });
  assert.equal((await openAlerts(db)).length, 0);
  assert.ok(tg.sent.some((text) => /已恢复/.test(text)));
});

test("48h without a sample is stale, never ok; states distinguished", async (t) => {
  const db = await setup(t);
  const calls = [];
  await runPaymentProbeOnce({
    db, now: T0, channel: "alipay", createEntry: okEntry(calls),
  });
  let probes = await paymentProbeHealth(db, new Date(T0 + 3600_000));
  assert.equal(probes.channels.alipay.state, "ok");
  assert.equal(probes.channels.wechat_pay.state, "unknown");
  probes = await paymentProbeHealth(db, new Date(T0 + 49 * 3600_000));
  assert.equal(probes.channels.alipay.state, "stale");
  assert.equal(probes.channels.alipay.freshness, "stale");
  probes = await paymentProbeHealth(
    db, new Date(T0 + 3600_000), { configured: false });
  assert.equal(probes.channels.alipay.state, "not_configured");
});

test("storage failure during evaluate resolves nothing", async (t) => {
  const db = await setup(t);
  const calls = [];
  await runPaymentProbeTick({ db, now: T0, createEntry: failEntry(calls) });
  await runPaymentProbeTick({
    db, now: T0 + 31 * 60_000, createEntry: failEntry(calls),
  });
  assert.equal((await openAlerts(db)).length, 1);
  await db.prepare("DROP TABLE platform_payment_probes").run();
  const r = await evaluatePaymentProbeAlerts({
    db, now: T0 + 62 * 60_000,
  });
  assert.equal(r.storageError, true);
  assert.deepEqual(r.resolved, []);
  assert.equal((await openAlerts(db)).length, 1);
  const probes = await paymentProbeHealth(db, new Date(T0 + 62 * 60_000));
  assert.equal(probes.collected, false);
  assert.equal(probes.reason, "not_collected");
});

test("prune keeps newest ok and newest fail per channel", async (t) => {
  const db = await setup(t);
  const old = T0 - 40 * 24 * 3600_000;
  const seed = (ref, outcome, at) => db.prepare(
    `INSERT INTO platform_payment_probes
       (probe_ref, channel, amount_minor, outcome, slot_key,
        planned_at, attempted_at, completed_at, created_at)
     VALUES (?, 'alipay', 1000, ?, ?, ?, ?, ?, ?)`,
  ).bind(ref, outcome, `slot:${ref}`, iso(at), iso(at), iso(at), iso(at)).run();
  await seed("old_ok_1", "ok", old);
  await seed("old_ok_2", "ok", old + 3600_000);
  await seed("old_fail_1", "fail", old + 2 * 3600_000);
  await seed("old_fail_2", "fail", old + 3 * 3600_000);
  // Unconfigured tick: no new valid sample, so pruning must not
  // wipe the last ok/fail evidence either.
  await runPaymentProbeTick({
    db, now: T0, createEntry: null,
  });
  const refs = await db.prepare(
    `SELECT probe_ref FROM platform_payment_probes
      WHERE channel = 'alipay' ORDER BY created_at`)
    .all().then((r) => r.results.map((x) => x.probe_ref));
  // Newest old ok + newest old fail survive pruning (evidence
  // for hold/recovery decisions); older duplicates are pruned.
  assert.ok(refs.includes("old_ok_2"));
  assert.ok(refs.includes("old_fail_2"));
  assert.ok(!refs.includes("old_ok_1"));
  assert.ok(!refs.includes("old_fail_1"));
});
