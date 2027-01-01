// Ops alert system phase 1 (2026-12-29): migration 0040 local
// rehearsal, payment dual-channel rules, lifecycle (dedupe /
// re-notify / ack / cooldown / recovery), severity delivery,
// delivery-failure escalation, node-degraded delivery, evaluator
// self-monitoring + P2 digest, Admin API auth/shape, structured
// log redaction, relay whitelist. Local Miniflare D1 only; fault
// injection is synthetic rows, never production.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  ackOpsAlert, formatOpsAlertText, reconcileOpsAlerts,
  shouldNotifyOpsAlert,
} from "../src/ops-alerts.mjs";
import {
  classifyPaymentOrder, evaluateCertificateExpiryAlerts,
  evaluateOpsAlertsTick, evaluatePaymentChannel,
  evaluatePaymentGatewayAlerts, nodeLightVerdict,
  opsHealthProjection, paymentChannelHealth, sendP2DigestIfDue,
  syncNodeDegradedAlerts,
} from "../src/ops-alert-evaluators.mjs";
import {
  certificateVerdict, recordCertificateExpiry,
  recordSubscriptionRenderHeartbeat, subscriptionLightState,
} from "../src/ops-health-signals.mjs";
import { handleAdminOpsAlerts } from "../src/admin-ops-alert-routes.mjs";
import { resolveOpsCapabilities } from "../src/ops-capabilities.mjs";
import { resolveRelayOpsAlertRoute } from "../src/relay-money-entry.mjs";
import { errorShapeOf, log, maskAccountRef } from "../src/structured-log.mjs";

globalThis.crypto ??= webcrypto;

const T0 = Date.parse("2026-12-29T01:00:00.000Z"); // 09:00 Beijing
const iso = (ms) => new Date(ms).toISOString();
// A batch: certificate coverage is judged against the
// expected-domain list; this suite probes one domain.
const CERT_TEST_ENV = {
  OPS_CERT_EXPECTED_DOMAINS: "portal.example.test",
};
const TG_ENV = {
  OPS_ALERT_CHANNEL: "telegram",
  OPS_ALERT_TELEGRAM_BOT_TOKEN: "test-bot-token",
  OPS_ALERT_TELEGRAM_CHAT_ID: "12345",
  OPS_ALERT_ADMIN_URL: "https://admin.example.test/ops-alerts",
};

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function setup(t) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "ops-alerts-phase1" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  // Legacy rows in the 0036 shape, preserved across 0040.
  await db.batch([
    db.prepare(`INSERT INTO platform_ops_alerts
      (id, alert_key, kind, node_ref, state, first_fired_at,
       notify_count, delivery_state, payload_json)
      VALUES ('legacy1', 'stall:node-vultr-jp-01:nic',
        'collector_stall', 'node-vultr-jp-01', 'resolved',
        '2026-12-28T00:00:00.000Z', 1, 'sent', '{"collectorKey":"nic"}')`),
    db.prepare(`INSERT INTO platform_ops_alerts
      (id, alert_key, kind, node_ref, state, first_fired_at,
       notify_count, delivery_state, payload_json)
      VALUES ('legacy2', 'quota:node-vultr-jp-01:2026-12-01:80',
        'node_quota', 'node-vultr-jp-01', 'firing',
        '2026-12-28T01:00:00.000Z', 0, 'disabled', '{"tierPct":80}')`),
  ]);
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  await db.batch([
    `CREATE TABLE platform_payment_orders (
       payment_order_ref TEXT PRIMARY KEY, account_id TEXT,
       payment_method TEXT, status TEXT, provider_order_ref TEXT,
       created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE platform_node_skeleton (
       node_ref TEXT PRIMARY KEY, state TEXT)`,
    `CREATE TABLE platform_subscription_activations (
       id TEXT PRIMARY KEY, state TEXT, activated_at TEXT)`,
    `CREATE TABLE platform_desktop_sessions (
       id TEXT PRIMARY KEY, created_at_ms INTEGER)`,
  ].map((sql) => db.prepare(sql)));
  return { db };
}

let orderSeq = 0;
async function addOrder(db, { method, status, ref = null, at }) {
  orderSeq += 1;
  await db.prepare(`INSERT INTO platform_payment_orders VALUES
    (?, 'acct', ?, ?, ?, ?, ?)`)
    .bind(`ord-${orderSeq}`, method, status, ref, iso(at), iso(at)).run();
}
const failOrder = (db, method, at) => addOrder(db, {
  method, status: "created", at,
  ref: "diag-http502-none-none-none-qnone-len0-enone",
});
const okOrder = (db, method, at) => addOrder(db, {
  method, status: "entry_ready", ref: `prov-${at}`, at,
});
async function alerts(db, kind) {
  const { results } = await db.prepare(
    `SELECT * FROM platform_ops_alerts
      ${kind ? "WHERE kind = ?" : ""} ORDER BY first_fired_at, id`,
  ).bind(...(kind ? [kind] : [])).all();
  return results ?? [];
}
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

test("migration 0040: legacy rows preserved, kind CHECK gone, ack state", async (t) => {
  const { db } = await setup(t);
  const rows = await alerts(db);
  assert.equal(rows.length, 2);
  const legacy1 = rows.find((r) => r.id === "legacy1");
  assert.equal(legacy1.subject_ref, "node-vultr-jp-01");
  assert.equal(legacy1.severity, "P1");
  const legacy2 = rows.find((r) => r.id === "legacy2");
  assert.equal(legacy2.severity, "P2"); // quota tier 80
  // New kind + acked state insert without another rebuild.
  await db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, node_ref, subject_ref, severity, state,
     first_fired_at, acked_by, acked_at)
    VALUES ('new1', 'payment_gateway:wechat_pay', 'payment_gateway',
      NULL, 'payment:wechat_pay', 'P1', 'acked', ?, 'yi', ?)`)
    .bind(iso(T0), iso(T0)).run();
  // Open-row dedupe covers acked too.
  await assert.rejects(db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, subject_ref, severity, state, first_fired_at)
    VALUES ('new2', 'payment_gateway:wechat_pay', 'payment_gateway',
      'payment:wechat_pay', 'P1', 'firing', ?)`).bind(iso(T0)).run());
  const heartbeat = await db.prepare(
    "SELECT name FROM sqlite_master WHERE name = ?")
    .bind("platform_ops_evaluator_heartbeats").first();
  assert.ok(heartbeat);
});

test("payment classification: diag failure vs success vs ignored", () => {
  assert.equal(classifyPaymentOrder({
    status: "created", provider_order_ref: "diag-http502-x",
  }), "failure");
  assert.equal(classifyPaymentOrder({
    status: "entry_ready", provider_order_ref: "prov",
  }), "success");
  // User did not pay / business rejection: no diag shape.
  assert.equal(classifyPaymentOrder({
    status: "expired", provider_order_ref: null,
  }), "ignored");
  assert.equal(classifyPaymentOrder({
    status: "pending", provider_order_ref: "prov",
  }), "success");
  const verdict = evaluatePaymentChannel([
    { status: "entry_ready", provider_order_ref: "p", created_at: iso(T0) },
    { status: "created", provider_order_ref: "diag-http502-x", created_at: iso(T0 + 60_000) },
    { status: "created", provider_order_ref: "diag-http502-x", created_at: iso(T0 + 120_000) },
  ], new Date(T0 + 180_000));
  assert.equal(verdict.firing, false); // only 2 trailing failures
});

test("payment single channel P1, dedupe, ack stops renotify, recovery", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  for (let i = 0; i < 4; i += 1) {
    await failOrder(db, "wechat_pay", T0 + i * 60_000);
  }
  await okOrder(db, "alipay", T0);
  const first = await evaluatePaymentGatewayAlerts({
    db, env: TG_ENV, now: new Date(T0 + 5 * 60_000), fetchFn: tg.fetchFn,
  });
  assert.deepEqual(first.open, ["payment_gateway:wechat_pay"]);
  assert.equal(tg.sent.length, 1);
  assert.match(tg.sent[0], /【P1 支付】微信渠道 15 分钟 4 笔出码失败（上游 502），支付宝正常/);
  assert.match(tg.sent[0], /排查标识：payment_gateway:wechat_pay/);
  // Dedupe: same fault, next tick inside renotify window, no resend.
  await evaluatePaymentGatewayAlerts({
    db, env: TG_ENV, now: new Date(T0 + 10 * 60_000), fetchFn: tg.fetchFn,
  });
  assert.equal(tg.sent.length, 1);
  assert.equal((await alerts(db, "payment_gateway")).length, 1);
  // P1 renotify after 60 min unacked.
  await evaluatePaymentGatewayAlerts({
    db, env: TG_ENV, now: new Date(T0 + 70 * 60_000), fetchFn: tg.fetchFn,
  });
  // Window moved past failures: held by recovery gate (no success,
  // but 15 min quiet since last failure at T0+3m -> resolved).
  const rows = await alerts(db, "payment_gateway");
  assert.equal(rows[0].state, "resolved");
  assert.match(tg.sent.at(-1), /出码已恢复/);
  assert.match(tg.sent.at(-1), /持续/);
});

test("payment ack: recorded, no renotify, still resolves on recovery", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  for (let i = 0; i < 3; i += 1) await failOrder(db, "alipay", T0 + i * 60_000);
  await evaluatePaymentGatewayAlerts({
    db, env: TG_ENV, now: new Date(T0 + 4 * 60_000), fetchFn: tg.fetchFn,
  });
  const [row] = await alerts(db, "payment_gateway");
  const acked = await ackOpsAlert({
    db, alertId: row.id, ackedBy: "cognito-admin:yi",
    now: new Date(T0 + 5 * 60_000),
  });
  assert.equal(acked.state, "acked");
  assert.equal(acked.acked_by, "cognito-admin:yi");
  assert.equal(shouldNotifyOpsAlert(acked, new Date(T0 + 500 * 60_000)), false);
  // Two successes recover it; recovery notice still sent.
  await okOrder(db, "alipay", T0 + 6 * 60_000);
  await okOrder(db, "alipay", T0 + 7 * 60_000);
  await evaluatePaymentGatewayAlerts({
    db, env: TG_ENV, now: new Date(T0 + 8 * 60_000), fetchFn: tg.fetchFn,
  });
  const [after] = await alerts(db, "payment_gateway");
  assert.equal(after.state, "resolved");
  assert.match(tg.sent.at(-1), /支付宝渠道出码已恢复/);
});

test("payment dual channel merges into one P0", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  for (const method of ["wechat_pay", "alipay"]) {
    for (let i = 0; i < 3; i += 1) await failOrder(db, method, T0 + i * 60_000);
  }
  const result = await evaluatePaymentGatewayAlerts({
    db, env: TG_ENV, now: new Date(T0 + 4 * 60_000), fetchFn: tg.fetchFn,
  });
  assert.deepEqual(result.open, ["payment_gateway:both"]);
  const rows = await alerts(db, "payment_gateway");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].severity, "P0");
  assert.match(tg.sent[0], /【P0 支付】微信和支付宝双渠道出码都失败/);
  const health = await paymentChannelHealth(db, new Date(T0 + 4 * 60_000));
  assert.equal(health.wechat_pay.state, "firing");
  assert.equal(health.alipay.lastHour.failures, 3);
  assert.equal(health.alipay.lastHour.successRate, 0);
});

test("cooldown: recurrence P3 twice, third restores severity", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  const desired = [{
    alertKey: "payment_gateway:wechat_pay", kind: "payment_gateway",
    subjectRef: "payment:wechat_pay", severity: "P1",
    payload: { channel: "wechat_pay", channels: ["wechat_pay"], windowFailures: 3 },
  }];
  const run = (minute, want) => reconcileOpsAlerts({
    db, env: TG_ENV, desired: want, ownedKinds: ["payment_gateway"],
    now: new Date(T0 + minute * 60_000), fetchFn: tg.fetchFn,
  });
  await run(0, desired);
  await run(1, []);
  await run(2, desired); // recurrence 1 -> P3, silent
  let rows = await alerts(db, "payment_gateway");
  assert.equal(rows.at(-1).severity, "P3");
  await run(3, []);
  await run(4, desired); // recurrence 2 -> P3
  rows = await alerts(db, "payment_gateway");
  assert.equal(rows.at(-1).severity, "P3");
  await run(5, []);
  const sentBefore = tg.sent.length;
  await run(6, desired); // recurrence 3 -> P1 + notify
  rows = await alerts(db, "payment_gateway");
  assert.equal(rows.at(-1).severity, "P1");
  assert.equal(tg.sent.length, sentBefore + 1);
});

// P1 (#1198 review): an absorbed close (single merged into the
// dual P0, then split back within the cooldown) is not a
// recurrence -- the surviving single must come back at full
// severity, not P3 cooldown-suppressed, while still failing.
for (const channel of ["wechat_pay", "alipay"]) {
  test(`cooldown: absorbed merge/split does not suppress ${channel}`, async (t) => {
    const { db } = await setup(t);
    const tg = telegramCapture();
    const single = [{
      alertKey: `payment_gateway:${channel}`, kind: "payment_gateway",
      subjectRef: `payment:${channel}`, severity: "P1",
      payload: { channel, channels: [channel], windowFailures: 3 },
    }];
    const both = [{
      alertKey: "payment_gateway:both", kind: "payment_gateway",
      subjectRef: "payment:both", severity: "P0",
      payload: { channels: ["wechat_pay", "alipay"], windowFailures: 6 },
    }];
    const run = (minute, desired, silentResolveKeys = new Set()) =>
      reconcileOpsAlerts({
        db, env: TG_ENV, desired, ownedKinds: ["payment_gateway"],
        now: new Date(T0 + minute * 60_000), fetchFn: tg.fetchFn,
        silentResolveKeys,
      });
    await run(0, single); // single P1 firing
    await run(1, both, new Set([
      "payment_gateway:wechat_pay", "payment_gateway:alipay",
    ])); // absorbed into dual P0
    await run(2, single, new Set(["payment_gateway:both"])); // split back
    const rows = await alerts(db, "payment_gateway");
    const absorbed = rows.filter((r) => r.state === "resolved");
    assert.equal(absorbed.length, 2); // single + dual, both absorbed
    for (const row of absorbed) {
      assert.equal(JSON.parse(row.payload_json).absorbedResolve, true);
    }
    // Original payload fields survive the absorbed-close stamp.
    assert.equal(
      JSON.parse(absorbed[0].payload_json).channel, channel);
    const open = rows.filter((r) => r.state === "firing");
    assert.equal(open.length, 1);
    assert.equal(open[0].alert_key, `payment_gateway:${channel}`);
    assert.equal(open[0].severity, "P1"); // not P3-suppressed
    assert.equal(
      JSON.parse(open[0].payload_json).cooldownSuppressed, undefined);
    // Single, dual, split-back single each notified; no recovery
    // notice for either absorbed close.
    assert.equal(tg.sent.length, 3);
  });
}

test("cooldown: absorbed closes excluded from 3-recurrence count, real resolves still count", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  const single = [{
    alertKey: "payment_gateway:wechat_pay", kind: "payment_gateway",
    subjectRef: "payment:wechat_pay", severity: "P1",
    payload: { channel: "wechat_pay", channels: ["wechat_pay"], windowFailures: 3 },
  }];
  const both = [{
    alertKey: "payment_gateway:both", kind: "payment_gateway",
    subjectRef: "payment:both", severity: "P0",
    payload: { channels: ["wechat_pay", "alipay"], windowFailures: 6 },
  }];
  const run = (minute, desired, silentResolveKeys = new Set()) =>
    reconcileOpsAlerts({
      db, env: TG_ENV, desired, ownedKinds: ["payment_gateway"],
      now: new Date(T0 + minute * 60_000), fetchFn: tg.fetchFn,
      silentResolveKeys,
    });
  const lastSingle = async () => (await alerts(db, "payment_gateway"))
    .filter((r) => r.alert_key === "payment_gateway:wechat_pay").at(-1);
  await run(0, single);
  await run(1, both, new Set([
    "payment_gateway:wechat_pay", "payment_gateway:alipay",
  ])); // absorbed close (must not count)
  await run(2, single, new Set(["payment_gateway:both"]));
  assert.equal((await lastSingle()).severity, "P1");
  await run(3, []); // real recovery
  await run(4, single); // real recurrence 1 -> P3
  assert.equal((await lastSingle()).severity, "P3");
  assert.equal(
    JSON.parse((await lastSingle()).payload_json).cooldownSuppressed, true);
  await run(5, []);
  await run(6, single); // real recurrence 2 -> still P3; counting
  // the absorbed close would make this the 3rd and restore P1.
  assert.equal((await lastSingle()).severity, "P3");
  await run(7, []);
  const sentBefore = tg.sent.length;
  await run(8, single); // real recurrence 3 -> P1 restored + notify
  assert.equal((await lastSingle()).severity, "P1");
  assert.equal(tg.sent.length, sentBefore + 1);
  // Only the absorbed single row carries the marker.
  const singles = (await alerts(db, "payment_gateway"))
    .filter((r) => r.alert_key === "payment_gateway:wechat_pay");
  assert.deepEqual(singles.map(
    (r) => JSON.parse(r.payload_json).absorbedResolve === true),
  [true, false, false, false, false]);
});

test("cooldown: malformed legacy payload counts as real resolve, no throw", async (t) => {
  const { db } = await setup(t);
  await db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, subject_ref, severity, state,
     first_fired_at, resolved_at, payload_json)
    VALUES ('badjson1', 'payment_gateway:alipay', 'payment_gateway',
      'payment:alipay', 'P1', 'resolved', ?, ?, 'not-json')`)
    .bind(iso(T0), iso(T0)).run();
  await reconcileOpsAlerts({
    db, env: TG_ENV, ownedKinds: ["payment_gateway"],
    now: new Date(T0 + 60_000), fetchFn: telegramCapture().fetchFn,
    desired: [{
      alertKey: "payment_gateway:alipay", kind: "payment_gateway",
      subjectRef: "payment:alipay", severity: "P1",
      payload: { channel: "alipay", channels: ["alipay"], windowFailures: 3 },
    }],
  });
  const rows = await alerts(db, "payment_gateway");
  assert.equal(rows.at(-1).severity, "P3");
});

test("delivery failure: 3 attempts, escalates P0, banner flag in payload", async (t) => {
  const { db } = await setup(t);
  let calls = 0;
  const fetchFn = async () => { calls += 1; return { ok: false }; };
  await reconcileOpsAlerts({
    db, env: TG_ENV, ownedKinds: ["payment_gateway"],
    now: new Date(T0), fetchFn,
    desired: [{
      alertKey: "payment_gateway:alipay", kind: "payment_gateway",
      subjectRef: "payment:alipay", severity: "P1",
      payload: { channel: "alipay", channels: ["alipay"], windowFailures: 3 },
    }],
  });
  assert.equal(calls, 3);
  const [row] = await alerts(db, "payment_gateway");
  assert.equal(row.delivery_state, "failed");
  assert.equal(row.delivery_attempts, 3);
  assert.equal(row.severity, "P0");
  assert.equal(JSON.parse(row.payload_json).deliveryFailed, true);
  // Unconfigured channel: record only, no escalation, no calls.
  const { db: db2 } = await setup(t);
  await reconcileOpsAlerts({
    db: db2, env: {}, ownedKinds: ["payment_gateway"],
    now: new Date(T0), fetchFn,
    desired: [{
      alertKey: "payment_gateway:alipay", kind: "payment_gateway",
      subjectRef: "payment:alipay", severity: "P1",
      payload: { channel: "alipay", channels: ["alipay"], windowFailures: 3 },
    }],
  });
  const [row2] = await alerts(db2, "payment_gateway");
  assert.equal(row2.delivery_state, "disabled");
  assert.equal(row2.severity, "P1");
});

test("node degraded: sole node P0 delivery + recovery notice", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  await db.prepare(
    "INSERT INTO platform_node_skeleton VALUES ('node-vultr-jp-01', 'degraded')",
  ).run();
  await db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, node_ref, subject_ref, severity, state,
     first_fired_at, delivery_state, payload_json)
    VALUES ('deg1', 'node_degraded:node-vultr-jp-01', 'node_degraded',
      'node-vultr-jp-01', 'node-vultr-jp-01', 'P1', 'firing', ?,
      'pending', '{"staleThresholdMinutes":15}')`).bind(iso(T0)).run();
  const sync = await syncNodeDegradedAlerts({
    db, env: TG_ENV, now: new Date(T0 + 60_000), fetchFn: tg.fetchFn,
  });
  assert.equal(sync.severity, "P0"); // sole owned node
  assert.match(tg.sent[0], /【P0 节点】日本东京节点超过 15 分钟没有心跳/);
  await db.prepare(
    `UPDATE platform_ops_alerts SET state = 'resolved', resolved_at = ?
      WHERE id = 'deg1'`).bind(iso(T0 + 20 * 60_000)).run();
  await syncNodeDegradedAlerts({
    db, env: TG_ENV, now: new Date(T0 + 21 * 60_000), fetchFn: tg.fetchFn,
  });
  assert.match(tg.sent.at(-1), /心跳已恢复/);
  assert.match(tg.sent.at(-1), /持续 20 分钟/);
});

test("evaluator tick: heartbeat, stall incident, P2 digest, health", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  // Previous tick 40 min ago -> incident recorded + notified.
  await db.prepare(`INSERT INTO platform_ops_evaluator_heartbeats
    VALUES ('ops_tick', ?, ?, '{}')`).bind(iso(T0), iso(T0)).run();
  const tick = await evaluateOpsAlertsTick({
    db, env: TG_ENV, now: new Date(T0 + 40 * 60_000), fetchFn: tg.fetchFn,
  });
  assert.equal(tick.results.certificate.skipped,
    "no_certificate_expiry_source");
  assert.ok(tg.sent.some((text) => /告警评估器曾停摆/.test(text)));
  const heartbeat = await db.prepare(
    `SELECT * FROM platform_ops_evaluator_heartbeats
      WHERE evaluator_key = 'ops_tick'`).first();
  assert.equal(heartbeat.last_evaluated_at, iso(T0 + 40 * 60_000));
  // Legacy P2 quota row is firing -> the tick already sent the
  // daily digest once; a second call the same Beijing day is a no-op.
  assert.ok(tg.sent.some((text) => /【P2 日报】/.test(text)));
  const digest = await sendP2DigestIfDue({
    db, env: TG_ENV, now: new Date(T0 + 41 * 60_000), fetchFn: tg.fetchFn,
  });
  assert.equal(digest.reason, "already_sent_today");
  const again = await sendP2DigestIfDue({
    db, env: TG_ENV, now: new Date(T0 + 42 * 60_000), fetchFn: tg.fetchFn,
  });
  assert.equal(again.reason, "already_sent_today");
  const health = await opsHealthProjection(db, {
    now: new Date(T0 + 41 * 60_000), env: TG_ENV,
  });
  assert.equal(health.evaluator.state, "ok");
  assert.equal(health.lights.subscription.state, "unknown"); // no fake green
  assert.equal(health.lights.login.state, "unknown");
  assert.equal(health.certificate.state, "unknown");
  // Stale evaluator is visible without any alert row.
  const stale = await opsHealthProjection(db, {
    now: new Date(T0 + 90 * 60_000), env: TG_ENV,
  });
  assert.equal(stale.evaluator.state, "stale");
});

test("renotify intervals: P0 15m, P1 60m, P2/P3 never immediate", () => {
  const base = {
    state: "firing", last_notified_at: iso(T0), payload_json: "{}",
  };
  assert.equal(shouldNotifyOpsAlert(
    { ...base, severity: "P0" }, new Date(T0 + 14 * 60_000)), false);
  assert.equal(shouldNotifyOpsAlert(
    { ...base, severity: "P0" }, new Date(T0 + 15 * 60_000)), true);
  assert.equal(shouldNotifyOpsAlert(
    { ...base, severity: "P1" }, new Date(T0 + 59 * 60_000)), false);
  assert.equal(shouldNotifyOpsAlert(
    { ...base, severity: "P1" }, new Date(T0 + 60 * 60_000)), true);
  assert.equal(shouldNotifyOpsAlert(
    { ...base, severity: "P2", last_notified_at: null },
    new Date(T0)), false);
  assert.equal(shouldNotifyOpsAlert(
    { ...base, severity: "P3", last_notified_at: null },
    new Date(T0)), false);
});

test("format: 定版 payment + recovery duration", () => {
  const text = formatOpsAlertText({
    kind: "payment_gateway", severity: "P1", state: "firing",
    alert_key: "payment_gateway:wechat_pay",
    first_fired_at: iso(T0),
    payload_json: JSON.stringify({
      channel: "wechat_pay", channels: ["wechat_pay"],
      windowFailures: 4, failureShapeText: "上游 502",
      otherChannelState: "normal",
    }),
  }, TG_ENV);
  assert.match(text, /【P1 支付】微信渠道 15 分钟 4 笔出码失败（上游 502），支付宝正常。/);
  assert.match(text, /开始 09:00（北京时间）/);
  assert.match(text, /Admin 查看：https:\/\/admin\.example\.test\/ops-alerts/);
});

test("structured log: redaction + error shape", () => {
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(line);
  try {
    log("error", "payment_order_create_failed", {
      reqId: "req_abc", accountRef: "yi@example.com",
      subjectRef: "payment:wechat_pay",
      errorShape: { code: "recharge_order_not_created", diagShape: "diag-http502-x" },
      codeUrl: "weixin://wxpay/bizpayurl?pr=secret",
      note: "mail yi@example.com Bearer abc.def",
    });
  } finally { console.error = original; }
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.event, "payment_order_create_failed");
  assert.equal(parsed.account_ref, "yi***@example.com");
  assert.equal(parsed.error_shape, "diag-http502-x");
  assert.equal("codeUrl" in parsed, false);
  assert.doesNotMatch(lines[0], /bizpayurl|abc\.def|yi@example/);
  assert.equal(maskAccountRef("acct-123456"), "acct***56");
  assert.equal(errorShapeOf(new Error("boom")), "Error");
});

test("relay whitelist: ops alert read/write + query validation", () => {
  assert.deepEqual(
    resolveRelayOpsAlertRoute("/api/read/v1/admin/platform/ops-alerts/banner"),
    {
      workerPath: "/api/admin/platform/ops-alerts/banner",
      kind: "ops_alert_read", method: "GET",
    });
  assert.equal(resolveRelayOpsAlertRoute(
    "/api/read/v1/admin/platform/ops-alerts",
    "?state=open&kind=payment_gateway&limit=20").workerPath,
  "/api/admin/platform/ops-alerts?state=open&kind=payment_gateway&limit=20");
  assert.equal(resolveRelayOpsAlertRoute(
    "/api/read/v1/admin/platform/ops-alerts", "?kind=bogus"), null);
  assert.deepEqual(
    resolveRelayOpsAlertRoute(
      "/api/write/v1/admin/platform/ops-alerts/opsalert_1/ack"),
    {
      workerPath: "/api/admin/platform/ops-alerts/opsalert_1/ack",
      kind: "ops_alert_write", method: "POST",
    });
  assert.equal(resolveRelayOpsAlertRoute(
    "/api/write/v1/admin/platform/ops-alerts/opsalert_1/delete"), null);
});

test("admin API: capability gate, list/banner/health, ack fresh MFA", async (t) => {
  const f = await fixture(t);
  const db = f.db;
  // Carrier table first: 0040 rebuilds platform_ops_alerts, which
  // makes SQLite reparse fixture trigger bodies (skeleton precedent).
  await db.prepare(`CREATE TABLE IF NOT EXISTS platform_entitlements (
    id TEXT PRIMARY KEY, account_id TEXT, status TEXT, plan TEXT,
    traffic_limit_bytes INTEGER, valid_from TEXT, valid_until TEXT)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS checkout_fixture_legacy_mode (
    account_id TEXT, entitlement_id TEXT, mode TEXT,
    version INTEGER, purchase_allowed INTEGER)`).run();
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  await db.batch([
    `CREATE TABLE platform_payment_orders (
       payment_order_ref TEXT PRIMARY KEY, account_id TEXT,
       payment_method TEXT, status TEXT, provider_order_ref TEXT,
       created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE platform_node_skeleton (
       node_ref TEXT PRIMARY KEY, state TEXT)`,
    `CREATE TABLE platform_subscription_activations (
       id TEXT PRIMARY KEY, state TEXT, activated_at TEXT)`,
    `CREATE TABLE platform_desktop_sessions (
       id TEXT PRIMARY KEY, created_at_ms INTEGER)`,
  ].map((sql) => db.prepare(sql)));
  try {
    await db.prepare(
      "ALTER TABLE platform_accounts ADD COLUMN metadata_json TEXT").run();
  } catch { /* exists */ }
  await db.prepare("UPDATE platform_accounts SET metadata_json = ? WHERE id = 'acct'")
    .bind(JSON.stringify({ node_role: "super_admin" })).run();
  await db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, subject_ref, severity, state, first_fired_at,
     delivery_state, payload_json)
    VALUES ('a1', 'payment_gateway:wechat_pay', 'payment_gateway',
      'payment:wechat_pay', 'P1', 'firing', ?, 'sent',
      '{"channel":"wechat_pay","channels":["wechat_pay"],"windowFailures":4}')`)
    .bind(iso(T0)).run();
  const env = {
    CONTROL_DB: db, BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  const actor = {
    subject: "admin-1", accountRef: "acct",
    authTime: Math.floor(T0 / 1000) - 60,
  };
  const options = { now: T0 + 10 * 60_000 };
  const get = (path, who = actor) => handleAdminOpsAlerts(
    new Request(`https://worker.test${path}`), env, options, who);
  const list = await (await get("/api/admin/platform/ops-alerts")).json();
  assert.equal(list.alerts.length, 1);
  assert.equal(list.alerts[0].severity, "P1");
  assert.equal(list.alerts[0].durationMs, 10 * 60_000);
  const banner = await (await get(
    "/api/admin/platform/ops-alerts/banner")).json();
  assert.equal(banner.level, "red"); // P1 firing + evaluator stale
  assert.equal(banner.redCount, 1);
  const health = await (await get(
    "/api/admin/platform/ops-alerts/health")).json();
  assert.equal(health.lights.payment.state, "red");
  assert.equal(health.lights.login.state, "unknown");
  // No capability -> 403 (plain admin account without grants).
  const denied = await get("/api/admin/platform/ops-alerts", {
    subject: "admin-2", accountRef: "nobody",
    authTime: Math.floor(T0 / 1000),
  });
  assert.equal(denied.status, 403);
  // Ack with stale MFA -> 403; fresh -> acked.
  const staleAck = await handleAdminOpsAlerts(
    new Request("https://worker.test/api/admin/platform/ops-alerts/a1/ack",
      { method: "POST" }),
    env, options, { ...actor, authTime: Math.floor(T0 / 1000) - 3600 });
  assert.equal(staleAck.status, 403);
  const ack = await handleAdminOpsAlerts(
    new Request("https://worker.test/api/admin/platform/ops-alerts/a1/ack",
      { method: "POST" }), env, options, actor);
  assert.equal(ack.status, 200);
  const ackBody = await ack.json();
  assert.equal(ackBody.alert.state, "acked");
  assert.equal(ackBody.alert.ackedBy, "cognito-admin:admin-1");
});

test("ops capability domain: ops_role/ops_capabilities gate alerts, node grants stay compatible", async (t) => {
  const f = await fixture(t);
  const db = f.db;
  await db.prepare(`CREATE TABLE IF NOT EXISTS platform_entitlements (
    id TEXT PRIMARY KEY, account_id TEXT, status TEXT, plan TEXT,
    traffic_limit_bytes INTEGER, valid_from TEXT, valid_until TEXT)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS checkout_fixture_legacy_mode (
    account_id TEXT, entitlement_id TEXT, mode TEXT,
    version INTEGER, purchase_allowed INTEGER)`).run();
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  try {
    await db.prepare(
      "ALTER TABLE platform_accounts ADD COLUMN metadata_json TEXT").run();
  } catch { /* exists */ }
  await db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, subject_ref, severity, state, first_fired_at,
     delivery_state, payload_json)
    VALUES ('a1', 'payment_gateway:wechat_pay', 'payment_gateway',
      'payment:wechat_pay', 'P1', 'firing', ?, 'sent', '{}')`)
    .bind(iso(T0)).run();
  const env = {
    CONTROL_DB: db, BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  const actor = {
    subject: "admin-1", accountRef: "acct",
    authTime: Math.floor(T0 / 1000) - 60,
  };
  const options = { now: T0 + 10 * 60_000 };
  const setMetadata = (value) => db.prepare(
    "UPDATE platform_accounts SET metadata_json = ? WHERE id = 'acct'")
    .bind(typeof value === "string" ? value : JSON.stringify(value)).run();
  const resetAlert = () => db.prepare(
    `UPDATE platform_ops_alerts SET state = 'firing',
       acked_by = NULL, acked_at = NULL WHERE id = 'a1'`).run();
  const get = () => handleAdminOpsAlerts(
    new Request("https://worker.test/api/admin/platform/ops-alerts"),
    env, options, actor);
  const ack = () => handleAdminOpsAlerts(
    new Request("https://worker.test/api/admin/platform/ops-alerts/a1/ack",
      { method: "POST" }), env, options, actor);

  // Production repro (2026-12-29): support_agent + giftcard
  // super_admin, no ops/node grant -> no alert access at all.
  // Other domains are deliberately not consulted.
  await setMetadata({
    support_role: "support_agent",
    support_capabilities: ["tickets.read", "tickets.write"],
    giftcard_role: "super_admin",
    notification_role: "super_admin",
  });
  const denied = await get();
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, "ops_capability_forbidden");
  assert.equal((await ack()).status, 403);

  // ops_role=super_admin (seeded alongside existing keys) reads
  // and acks; ack still passes fresh MFA + write gate above.
  await setMetadata({
    support_role: "support_agent",
    giftcard_role: "super_admin",
    ops_role: "super_admin",
  });
  assert.equal((await get()).status, 200);
  const opsAck = await ack();
  assert.equal(opsAck.status, 200);
  assert.equal((await opsAck.json()).alert.state, "acked");

  // Explicit ops.read alone: read-only, ack forbidden.
  await resetAlert();
  await setMetadata({ ops_capabilities: ["ops.read"] });
  assert.equal((await get()).status, 200);
  assert.equal((await ack()).status, 403);

  // Backward compatibility: existing node.read still reads (but
  // does not ack), node super_admin still acks.
  await setMetadata({ node_capabilities: ["node.read"] });
  assert.equal((await get()).status, 200);
  assert.equal((await ack()).status, 403);
  await setMetadata({ node_role: "super_admin" });
  assert.equal((await get()).status, 200);
  assert.equal((await ack()).status, 200);

  // Malformed metadata fails closed, never guesses a grant.
  await resetAlert();
  for (const bad of [
    "{not json",
    JSON.stringify(["ops_role", "super_admin"]),
    JSON.stringify({ ops_role: 1, ops_capabilities: "ops.read" }),
    JSON.stringify({ ops_capabilities: ["ops.admin", 42, null] }),
    JSON.stringify({ ops_role: "admin" }),
  ]) {
    await setMetadata(bad);
    assert.equal((await get()).status, 403, bad);
    assert.equal((await ack()).status, 403, bad);
  }

  // Capability source failure propagates for a 503, not a grant.
  await assert.rejects(
    resolveOpsCapabilities({
      prepare() { throw new Error("db down"); },
    }, "acct"),
    /ops_capability_source_unavailable/);
});

test("P1-1 cooldown: persistent desired stays P3 silent until expiry", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  const desired = [{
    alertKey: "payment_gateway:wechat_pay", kind: "payment_gateway",
    subjectRef: "payment:wechat_pay", severity: "P1",
    payload: { channel: "wechat_pay", channels: ["wechat_pay"], windowFailures: 3 },
  }];
  const run = (minute, want) => reconcileOpsAlerts({
    db, env: TG_ENV, desired: want, ownedKinds: ["payment_gateway"],
    now: new Date(T0 + minute * 60_000), fetchFn: tg.fetchFn,
  });
  await run(0, desired);
  await run(1, []);
  await run(2, desired); // recurrence -> P3 suppressed
  const sentAfterRecurrence = tg.sent.length;
  for (const minute of [7, 12, 17, 27]) {
    await run(minute, desired); // still desired, inside cooldown
    const rows = await alerts(db, "payment_gateway");
    assert.equal(rows.at(-1).severity, "P3", `minute ${minute}`);
    assert.equal(rows.at(-1).state, "firing");
  }
  assert.equal(tg.sent.length, sentAfterRecurrence); // never sent
  await run(33, desired); // cooldown (until minute 32) expired
  const rows = await alerts(db, "payment_gateway");
  assert.equal(rows.at(-1).severity, "P1");
  assert.equal(tg.sent.length, sentAfterRecurrence + 1);
});

test("P1-2 log redaction: subjectRef email, url/session/otp fields dropped", () => {
  const lines = [];
  const original = console.warn;
  console.warn = (line) => lines.push(line);
  try {
    log("warn", "key_path_request", {
      reqId: "req_x", subjectRef: "yi@example.com",
      url: "https://x.test/sub/a/SECRET", aggregateUrl: "https://x.test/?t=1",
      sessionId: "sess-1", otp: "123456", code: "999999",
      path: "/sub/a/[artifact]", status: 503,
    });
  } finally { console.warn = original; }
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.subject_ref, "yi***@example.com");
  for (const key of ["url", "aggregateUrl", "sessionId", "otp", "code"]) {
    assert.equal(key in parsed, false, key);
  }
  assert.doesNotMatch(lines[0], /SECRET|sess-1|123456|yi@example/);
});

test("P1-2 worker 5xx log never carries subscription artifact", async () => {
  const worker = (await import("../src/index.mjs")).default;
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(String(line));
  let response;
  try {
    response = await worker.fetch(
      new Request("https://worker.test/sub/a/SECRETARTIFACT123"), {});
  } finally { console.error = original; }
  assert.equal(response.status, 503);
  assert.ok(response.headers.get("x-request-id"));
  assert.ok(lines.length > 0);
  assert.doesNotMatch(lines.join("\n"), /SECRETARTIFACT123/);
  assert.match(lines.join("\n"), /\[artifact\]/);
});

async function setupLegacy0039(t) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "ops-alerts-legacy" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  // 0039 alerts shape (kind widened, no phase-1 columns).
  await db.batch([
    `CREATE TABLE platform_ops_alerts_0039 (
       id TEXT PRIMARY KEY, alert_key TEXT NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN
         ('collector_stall', 'node_quota', 'node_degraded')),
       node_ref TEXT NOT NULL,
       state TEXT NOT NULL DEFAULT 'firing'
         CHECK (state IN ('firing', 'resolved')),
       first_fired_at TEXT NOT NULL, last_notified_at TEXT,
       last_attempt_at TEXT,
       notify_count INTEGER NOT NULL DEFAULT 0,
       resolved_at TEXT,
       delivery_state TEXT NOT NULL DEFAULT 'disabled',
       payload_json TEXT NOT NULL DEFAULT '{}')`,
    `INSERT INTO platform_ops_alerts_0039
       SELECT * FROM platform_ops_alerts`,
    "DROP TABLE platform_ops_alerts",
    "ALTER TABLE platform_ops_alerts_0039 RENAME TO platform_ops_alerts",
    `CREATE UNIQUE INDEX platform_ops_alerts_firing_key_uidx
       ON platform_ops_alerts (alert_key) WHERE state = 'firing'`,
  ].map((sql) => db.prepare(sql)));
  return { db };
}

test("0039 shape with node_degraded row -> apply 0040 preserves it", async (t) => {
  const { db } = await setupLegacy0039(t);
  await db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, node_ref, state, first_fired_at,
     delivery_state, payload_json)
    VALUES ('deg-legacy', 'node_degraded:node-vultr-jp-01',
      'node_degraded', 'node-vultr-jp-01', 'firing', ?, 'disabled', '{}')`)
    .bind(iso(T0)).run();
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  const row = await db.prepare(
    "SELECT * FROM platform_ops_alerts WHERE id = 'deg-legacy'").first();
  assert.equal(row.kind, "node_degraded");
  assert.equal(row.subject_ref, "node-vultr-jp-01");
  assert.equal(row.severity, "P1");
  assert.equal(row.state, "firing");
});

test("P1-3 pre-0040 degrade: skeleton flip + admin projection survive", async (t) => {
  const { db } = await setupLegacy0039(t);
  await db.batch([
    `CREATE TABLE platform_node_skeleton (
       node_ref TEXT PRIMARY KEY, state TEXT, heartbeat_at TEXT,
       metering_receipt_at TEXT, degraded_since TEXT,
       auto_issuance INTEGER DEFAULT 0, updated_at TEXT)`,
    `CREATE TABLE platform_node_audit_log (
       id TEXT PRIMARY KEY, node_ref TEXT, actor_ref TEXT,
       action TEXT, detail_json TEXT, created_at TEXT)`,
    `CREATE TABLE platform_node_receipts (
       id TEXT PRIMARY KEY, node_ref TEXT, reported_at TEXT)`,
    `INSERT INTO platform_node_skeleton VALUES
       ('node-vultr-jp-01', 'ready', ?, NULL, NULL, 0, ?)`,
  ].map((sql, i) => (i === 3
    ? db.prepare(sql).bind(iso(T0 - 3600_000), iso(T0))
    : db.prepare(sql))));
  const { evaluateDegradedNodes } = await import("../src/node-skeleton.mjs");
  const result = await evaluateDegradedNodes({
    db, now: T0, env: {},
  });
  assert.deepEqual(result.degraded, ["node-vultr-jp-01"]);
  const skeleton = await db.prepare(
    "SELECT state FROM platform_node_skeleton WHERE node_ref = ?")
    .bind("node-vultr-jp-01").first();
  assert.equal(skeleton.state, "degraded");
  const alert = await db.prepare(
    "SELECT * FROM platform_ops_alerts WHERE kind = 'node_degraded'")
    .first();
  assert.equal(alert.state, "firing"); // old-shape row written
  const { nodeTrafficAdminProjection } = await import(
    "../src/commerce/node-traffic-metering-isolated.mjs");
  const projection = await nodeTrafficAdminProjection(db, {
    now: new Date(T0), env: {},
  });
  assert.ok(projection.nodes.length > 0); // Admin node page data ok
});

test("ack escalation across payment merge (split keeps ack)", async (t) => {
  const { db } = await setup(t);
  const tg = telegramCapture();
  for (let i = 0; i < 3; i += 1) await failOrder(db, "wechat_pay", T0 + i * 60_000);
  await evaluatePaymentGatewayAlerts({
    db, env: TG_ENV, now: new Date(T0 + 4 * 60_000), fetchFn: tg.fetchFn,
  });
  const [single] = await alerts(db, "payment_gateway");
  await ackOpsAlert({
    db, alertId: single.id, ackedBy: "cognito-admin:yi",
    now: new Date(T0 + 5 * 60_000),
  });
  // Alipay starts failing too -> scope expands beyond the acked
  // single P1: dual P0 is an escalation, re-notifies once and
  // does not inherit the confirmation as acked.
  for (let i = 0; i < 3; i += 1) {
    await failOrder(db, "alipay", T0 + (6 + i) * 60_000);
  }
  const sentBefore = tg.sent.length;
  await evaluatePaymentGatewayAlerts({
    db, env: TG_ENV, now: new Date(T0 + 10 * 60_000), fetchFn: tg.fetchFn,
  });
  const dual = (await alerts(db, "payment_gateway"))
    .find((row) => row.alert_key === "payment_gateway:both");
  assert.equal(dual.state, "firing");
  assert.equal(dual.severity, "P0");
  assert.equal(tg.sent.length, sentBefore + 1);
  const dualPayload = JSON.parse(dual.payload_json);
  assert.equal(dualPayload.ackHistory.length, 1);
  assert.equal(dualPayload.escalatedFromAck.severity, "P1");
});

test("P2 digest failure backoff: hourly, not every tick", async (t) => {
  const { db } = await setup(t);
  let calls = 0;
  const fetchFn = async () => { calls += 1; return { ok: false }; };
  const first = await sendP2DigestIfDue({
    db, env: TG_ENV, now: new Date(T0 + 60_000), fetchFn,
  });
  assert.equal(first.sent, false);
  const callsAfterFirst = calls;
  assert.ok(callsAfterFirst > 0);
  const second = await sendP2DigestIfDue({
    db, env: TG_ENV, now: new Date(T0 + 6 * 60_000), fetchFn,
  });
  assert.equal(second.reason, "digest_backoff");
  assert.equal(calls, callsAfterFirst);
});

test("self-monitoring states: not_enabled vs error vs stale", async (t) => {
  const { db } = await setup(t);
  const fresh = await opsHealthProjection(db, { now: new Date(T0), env: {} });
  assert.equal(fresh.evaluator.state, "not_enabled");
  await db.prepare(`INSERT INTO platform_ops_evaluator_heartbeats
    VALUES ('ops_tick', ?, ?, ?)`)
    .bind(iso(T0), iso(T0 - 3600_000),
      JSON.stringify({ errors: { payment: "Error:boom" } })).run();
  const errored = await opsHealthProjection(db, {
    now: new Date(T0 + 60_000), env: {},
  });
  assert.equal(errored.evaluator.state, "error");
  assert.equal(errored.evaluator.errors.payment, "Error:boom");
});

test("admin dispatcher rejects unauthenticated session", async () => {
  const { handleAdminBackend } = await import(
    "../src/admin-backend-routes.mjs");
  const response = await handleAdminBackend(
    new Request("https://worker.test/api/admin/platform/ops-alerts"),
    { CONTROL_DB: null },
    {
      sessionValidator: async () => ({
        response: new Response(
          JSON.stringify({ error: "unauthorized" }), { status: 401 }),
      }),
    });
  assert.equal(response.status, 401);
});

// ---- 2026-12-31 acceptance fixes ------------------------------------

// Payment filtering is deliberately asymmetric: a success state
// wins over a diag ref, a diag ref wins over expired/failed, and
// neither-shape orders are ignored. Lock the whole matrix so a
// refactor cannot silently flip a channel's verdict.
test("payment classification asymmetry matrix", () => {
  for (const status of ["entry_ready", "pending",
    "payment_verified", "credited", "reconciliation_required"]) {
    assert.equal(classifyPaymentOrder({
      status, provider_order_ref: "diag-http502-x",
    }), "success", `${status} + diag must stay success`);
    assert.equal(classifyPaymentOrder({
      status, provider_order_ref: null,
    }), "success", `${status} alone is success`);
  }
  for (const status of ["created", "expired", "failed_no_charge"]) {
    assert.equal(classifyPaymentOrder({
      status, provider_order_ref: "diag-fetch-x",
    }), "failure", `${status} + diag is failure`);
  }
  for (const status of ["expired", "failed_no_charge"]) {
    assert.equal(classifyPaymentOrder({
      status, provider_order_ref: "prov-real",
    }), "success", `${status} + real ref is success`);
    assert.equal(classifyPaymentOrder({
      status, provider_order_ref: null,
    }), "ignored", `${status} + no ref is ignored`);
  }
  assert.equal(classifyPaymentOrder({
    status: "created", provider_order_ref: null,
  }), "ignored");
  assert.equal(classifyPaymentOrder({
    status: "created", provider_order_ref: "prov-real",
  }), "ignored");
  // Window asymmetry: old failures do not fire, a trailing
  // success breaks the streak, successes dilute below 50%.
  const diag = (at) => ({
    status: "created", provider_order_ref: "diag-http502-x",
    created_at: iso(at),
  });
  const ok = (at) => ({
    status: "entry_ready", provider_order_ref: "prov",
    created_at: iso(at),
  });
  assert.equal(evaluatePaymentChannel(
    [diag(T0), diag(T0 + 60_000), diag(T0 + 120_000)],
    new Date(T0 + 20 * 60_000)).firing, false);
  assert.equal(evaluatePaymentChannel(
    [diag(T0), diag(T0 + 60_000), diag(T0 + 120_000),
      ok(T0 + 180_000)],
    new Date(T0 + 240_000)).firing, false);
  assert.equal(evaluatePaymentChannel(
    [ok(T0), ok(T0 + 30_000), ok(T0 + 60_000), ok(T0 + 90_000),
      diag(T0 + 120_000), diag(T0 + 150_000), diag(T0 + 180_000)],
    new Date(T0 + 240_000)).firing, false);
});

test("payment asymmetry: one channel down, other stays normal",
  async (t) => {
    const { db } = await setup(t);
    for (let i = 0; i < 3; i += 1) {
      await failOrder(db, "wechat_pay", T0 + i * 60_000);
    }
    await okOrder(db, "alipay", T0);
    await okOrder(db, "alipay", T0 + 60_000);
    await evaluatePaymentGatewayAlerts({
      db, env: {}, now: new Date(T0 + 180_000),
    });
    const open = (await alerts(db, "payment_gateway"))
      .filter((row) => row.state !== "resolved");
    assert.equal(open.length, 1);
    assert.equal(open[0].alert_key, "payment_gateway:wechat_pay");
    assert.equal(open[0].severity, "P1");
    const payload = JSON.parse(open[0].payload_json);
    assert.equal(payload.otherChannelState, "normal");
    const health = await paymentChannelHealth(
      db, new Date(T0 + 180_000));
    assert.equal(health.wechat_pay.state, "firing");
    assert.equal(health.alipay.state, "ok");
  });

test("payment asymmetry reversed: alipay down, wechat normal",
  async (t) => {
    const { db } = await setup(t);
    for (let i = 0; i < 3; i += 1) {
      await failOrder(db, "alipay", T0 + i * 60_000);
    }
    await okOrder(db, "wechat_pay", T0);
    await evaluatePaymentGatewayAlerts({
      db, env: {}, now: new Date(T0 + 180_000),
    });
    const open = (await alerts(db, "payment_gateway"))
      .filter((row) => row.state !== "resolved");
    assert.deepEqual(open.map((row) => row.alert_key),
      ["payment_gateway:alipay"]);
    assert.equal(
      JSON.parse(open[0].payload_json).otherChannelState, "normal");
  });

test("node light verdict: heartbeat proof, fallback, degraded",
  () => {
    const now = new Date(T0);
    const fresh = iso(T0 - 60_000);
    const stale = iso(T0 - 3600_000);
    assert.deepEqual(
      nodeLightVerdict({ counts: { ready: 1 },
        readyHeartbeatAt: fresh, now }).signal,
      "skeleton_heartbeat");
    // Ready label with a stale heartbeat is not green; the
    // collector fallback greens it, labelled as the weaker proof.
    const fallback = nodeLightVerdict({ counts: { ready: 1 },
      readyHeartbeatAt: stale, collectorHeartbeatAt: fresh, now });
    assert.equal(fallback.state, "green");
    assert.equal(fallback.signal, "collector_heartbeat");
    // No skeleton row at all (adopted node): collector fallback.
    assert.equal(nodeLightVerdict({
      counts: {}, collectorHeartbeatAt: fresh, now }).state, "green");
    // Ready + everything stale: unknown, never false green.
    assert.equal(nodeLightVerdict({ counts: { ready: 1 },
      readyHeartbeatAt: stale, collectorHeartbeatAt: stale,
      now }).state, "unknown");
    assert.equal(nodeLightVerdict({ counts: {}, now }).state,
      "unknown");
    // Degraded beats a fresh collector heartbeat.
    assert.equal(nodeLightVerdict({ counts: { degraded: 1 },
      collectorHeartbeatAt: fresh, now }).state, "red");
    assert.equal(nodeLightVerdict({ counts: { ready: 1 },
      readyHeartbeatAt: fresh, degradedOpen: 1, now }).state, "red");
  });

test("node light health: collector fallback then unknown/red",
  async (t) => {
    const { db } = await setup(t);
    await db.prepare(
      `INSERT INTO platform_node_collector_heartbeats
         (node_ref, collector_key, last_seen_at, last_success_at,
          updated_at)
       VALUES ('node-vultr-jp-01', 'user:hy2', ?, ?, ?)`,
    ).bind(iso(T0 - 60_000), iso(T0 - 60_000), iso(T0 - 60_000)).run();
    let health = await opsHealthProjection(db, { now: new Date(T0) });
    assert.equal(health.lights.node.state, "green");
    assert.equal(health.lights.node.signal, "collector_heartbeat");
    // Collector goes stale and skeleton only says ready (stub
    // shape without heartbeat_at): unknown, not green.
    await db.prepare(
      `UPDATE platform_node_collector_heartbeats
          SET last_success_at = ?`).bind(iso(T0 - 3600_000)).run();
    await db.prepare(
      `INSERT INTO platform_node_skeleton VALUES
         ('node-vultr-jp-01', 'ready')`).run();
    health = await opsHealthProjection(db, { now: new Date(T0) });
    assert.equal(health.lights.node.state, "unknown");
    await db.prepare(
      `UPDATE platform_node_skeleton SET state = 'degraded'`).run();
    health = await opsHealthProjection(db, { now: new Date(T0) });
    assert.equal(health.lights.node.state, "red");
  });

test("subscription light: render heartbeat bands, activation aux",
  async (t) => {
    const { db } = await setup(t);
    await applyMigration(db, "0046_ops_health_signals.sql");
    // Recent first-pull activation alone: unknown, aux field set.
    await db.prepare(
      `INSERT INTO platform_subscription_activations
         VALUES ('a1', 'activated', ?)`).bind(iso(T0 - 3600_000)).run();
    let health = await opsHealthProjection(db, { now: new Date(T0) });
    assert.equal(health.lights.subscription.state, "unknown");
    assert.equal(health.lights.subscription.signal,
      "subscription_render_heartbeat");
    assert.equal(health.lights.subscription.lastSuccessAt, null);
    assert.equal(
      health.lights.subscription.lastFirstPullActivationAt,
      iso(T0 - 3600_000));
    const stamp = async (at) => {
      await db.prepare(
        `INSERT INTO platform_subscription_render_heartbeats
           VALUES ('subscription_render', ?, ?)
         ON CONFLICT(signal_key) DO UPDATE SET
           last_success_at = excluded.last_success_at,
           updated_at = excluded.updated_at`,
      ).bind(iso(at), iso(at)).run();
      return opsHealthProjection(db, { now: new Date(T0) });
    };
    health = await stamp(T0 - 3600_000);
    assert.equal(health.lights.subscription.state, "green");
    health = await stamp(T0 - 12 * 3600_000);
    assert.equal(health.lights.subscription.state, "yellow");
    health = await stamp(T0 - 25 * 3600_000);
    assert.equal(health.lights.subscription.state, "unknown");
    assert.equal(subscriptionLightState(null, new Date(T0)),
      "unknown");
    assert.equal(subscriptionLightState(
      iso(T0 - 6 * 3600_000), new Date(T0)), "green");
    assert.equal(subscriptionLightState(
      iso(T0 - 24 * 3600_000), new Date(T0)), "yellow");
  });

test("render heartbeat writer: throttle, single row, fail-open",
  async (t) => {
    const { db } = await setup(t);
    // Pre-0046: fail-open, never throws into rendering.
    assert.equal(await recordSubscriptionRenderHeartbeat(
      db, new Date(T0)), false);
    await applyMigration(db, "0046_ops_health_signals.sql");
    assert.equal(await recordSubscriptionRenderHeartbeat(
      db, new Date(T0)), true);
    await recordSubscriptionRenderHeartbeat(
      db, new Date(T0 + 30_000));
    let row = await db.prepare(
      `SELECT * FROM platform_subscription_render_heartbeats`).first();
    assert.equal(row.last_success_at, iso(T0)); // throttled
    await recordSubscriptionRenderHeartbeat(
      db, new Date(T0 + 61_000));
    row = await db.prepare(
      `SELECT * FROM platform_subscription_render_heartbeats`).first();
    assert.equal(row.last_success_at, iso(T0 + 61_000));
    const { results } = await db.prepare(
      `SELECT COUNT(*) AS n
         FROM platform_subscription_render_heartbeats`).all();
    assert.equal(results[0].n, 1);
  });

test("certificate verdict thresholds 14/7/3 and expired", () => {
  const row = (days) => ({
    domain: "portal.example.test",
    not_after: iso(T0 + days * 86_400_000),
    checked_at: iso(T0),
  });
  const now = new Date(T0);
  assert.equal(certificateVerdict(row(30), now).firing, false);
  assert.deepEqual(
    [certificateVerdict(row(14), now).thresholdDays,
      certificateVerdict(row(14), now).severity], [14, "P2"]);
  assert.equal(certificateVerdict(row(7), now).thresholdDays, 7);
  assert.deepEqual(
    [certificateVerdict(row(3), now).thresholdDays,
      certificateVerdict(row(3), now).severity], [3, "P1"]);
  const expired = certificateVerdict(row(-1), now);
  assert.equal(expired.firing, true);
  assert.equal(expired.expired, true);
  assert.equal(expired.severity, "P1");
  assert.ok(expired.daysLeft <= 0);
});

test("certificate evaluator: fire, escalate, renew, health",
  async (t) => {
    const { db } = await setup(t);
    // No table yet: skipped with the phase-1 reason.
    assert.deepEqual(await evaluateCertificateExpiryAlerts(
      { db, now: new Date(T0) }),
    { skipped: "no_certificate_expiry_source" });
    await applyMigration(db, "0046_ops_health_signals.sql");
    // Table but no rows: still skipped/unknown, never green.
    assert.deepEqual(await evaluateCertificateExpiryAlerts(
      { db, now: new Date(T0) }),
    { skipped: "no_certificate_expiry_source" });
    let health = await opsHealthProjection(db, { now: new Date(T0) });
    assert.deepEqual(health.certificate,
      { state: "unknown", reason: "no_certificate_expiry_source" });
    await recordCertificateExpiry(db, {
      domain: "Portal.Example.Test",
      notAfter: iso(T0 + 10 * 86_400_000),
      checkedAt: new Date(T0),
    });
    // Stale probe replay must not overwrite fresher data.
    await recordCertificateExpiry(db, {
      domain: "portal.example.test",
      notAfter: iso(T0 + 90 * 86_400_000),
      checkedAt: new Date(T0 - 3600_000),
    });
    let stored = await db.prepare(
      `SELECT * FROM platform_certificate_expiry`).first();
    assert.equal(stored.not_after, iso(T0 + 10 * 86_400_000));
    await evaluateCertificateExpiryAlerts(
      { db, env: CERT_TEST_ENV, now: new Date(T0) });
    let open = (await alerts(db, "certificate_expiry"))
      .filter((row) => row.state !== "resolved");
    assert.equal(open.length, 1);
    assert.equal(open[0].severity, "P2");
    assert.equal(open[0].subject_ref, "portal.example.test");
    assert.equal(JSON.parse(open[0].payload_json).daysLeft, 10);
    health = await opsHealthProjection(db,
      { now: new Date(T0), env: CERT_TEST_ENV });
    assert.equal(health.certificate.state, "yellow");
    assert.equal(health.certificate.nearestDaysLeft, 10);
    // Eight days pass: same alert escalates to P1, no duplicate.
    const later = new Date(T0 + 8 * 86_400_000);
    await evaluateCertificateExpiryAlerts(
      { db, env: CERT_TEST_ENV, now: later });
    open = (await alerts(db, "certificate_expiry"))
      .filter((row) => row.state !== "resolved");
    assert.equal(open.length, 1);
    assert.equal(open[0].severity, "P1");
    health = await opsHealthProjection(db,
      { now: later, env: CERT_TEST_ENV });
    assert.equal(health.certificate.state, "red");
    // Renewal: probe writes a later expiry, alert resolves.
    await recordCertificateExpiry(db, {
      domain: "portal.example.test",
      notAfter: iso(T0 + 98 * 86_400_000),
      checkedAt: later,
    });
    await evaluateCertificateExpiryAlerts(
      { db, env: CERT_TEST_ENV, now: later });
    open = (await alerts(db, "certificate_expiry"))
      .filter((row) => row.state !== "resolved");
    assert.equal(open.length, 0);
    health = await opsHealthProjection(db,
      { now: later, env: CERT_TEST_ENV });
    assert.equal(health.certificate.state, "green");
    await assert.rejects(recordCertificateExpiry(db, {
      domain: "not a domain", notAfter: iso(T0),
    }), /certificate_domain_invalid/);
    stored = await db.prepare(
      `SELECT * FROM platform_certificate_expiry`).first();
    assert.equal(stored.domain, "portal.example.test");
  });

// FlinkBoard batch 1B (2027-01-01): server-side open-alert query.
// The banner/list must filter to unclosed rows BEFORE truncating,
// sort open rows P0->P3 / first-fired asc / id asc, and report the
// full filtered total so a truncated page can never hide the
// highest-severity alert or understate the count.
async function adminApiSetup(t) {
  const f = await fixture(t);
  const db = f.db;
  await db.prepare(`CREATE TABLE IF NOT EXISTS platform_entitlements (
    id TEXT PRIMARY KEY, account_id TEXT, status TEXT, plan TEXT,
    traffic_limit_bytes INTEGER, valid_from TEXT, valid_until TEXT)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS checkout_fixture_legacy_mode (
    account_id TEXT, entitlement_id TEXT, mode TEXT,
    version INTEGER, purchase_allowed INTEGER)`).run();
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  await db.batch([
    `CREATE TABLE platform_payment_orders (
       payment_order_ref TEXT PRIMARY KEY, account_id TEXT,
       payment_method TEXT, status TEXT, provider_order_ref TEXT,
       created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE platform_node_skeleton (
       node_ref TEXT PRIMARY KEY, state TEXT)`,
    `CREATE TABLE platform_subscription_activations (
       id TEXT PRIMARY KEY, state TEXT, activated_at TEXT)`,
    `CREATE TABLE platform_desktop_sessions (
       id TEXT PRIMARY KEY, created_at_ms INTEGER)`,
  ].map((sql) => db.prepare(sql)));
  try {
    await db.prepare(
      "ALTER TABLE platform_accounts ADD COLUMN metadata_json TEXT").run();
  } catch { /* exists */ }
  await db.prepare(
    "UPDATE platform_accounts SET metadata_json = ? WHERE id = 'acct'")
    .bind(JSON.stringify({ ops_role: "super_admin" })).run();
  const env = {
    CONTROL_DB: db, BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  const actor = {
    subject: "admin-1", accountRef: "acct",
    authTime: Math.floor(T0 / 1000) - 60,
  };
  const get = (path, now = T0 + 10 * 60_000) => handleAdminOpsAlerts(
    new Request(`https://worker.test${path}`), env, { now }, actor);
  const insert = (row) => db.prepare(`INSERT INTO platform_ops_alerts
    (id, alert_key, kind, subject_ref, severity, state, first_fired_at,
     resolved_at, delivery_state, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?)`).bind(
    row.id, row.alertKey ?? `${row.kind}:${row.id}`, row.kind,
    row.subjectRef ?? "node-vultr-jp-01", row.severity, row.state,
    iso(row.firstFiredAt), row.resolvedAt ? iso(row.resolvedAt) : null,
    JSON.stringify(row.payload ?? {}));
  return { db, get, insert };
}

test("1B summary: early P0 survives 200 resolved, then 200 open P2", async (t) => {
  const { db, get, insert } = await adminApiSetup(t);
  const rows = [insert({
    id: "early-p0", kind: "collector_stall", severity: "P0",
    state: "firing", firstFiredAt: T0,
  })];
  for (let i = 0; i < 200; i += 1) {
    rows.push(insert({
      id: `bulk-${String(i).padStart(3, "0")}`,
      kind: "metering_gap", severity: "P2", state: "resolved",
      firstFiredAt: T0 + (i + 1) * 60_000,
      resolvedAt: T0 + (i + 2) * 60_000,
    }));
  }
  await db.batch(rows);

  // Banner counts only the unclosed P0; resolved history cannot
  // bury it, and the full-scope counts ride alongside the detail.
  let banner = await (await get(
    "/api/admin/platform/ops-alerts/banner")).json();
  assert.equal(banner.redCount, 1);
  assert.equal(banner.yellowCount, 0);
  assert.equal(banner.p3Count, 0);
  assert.equal(banner.openCount, 1);
  assert.equal(banner.highestSeverity, "P0");
  assert.deepEqual(banner.severityCounts,
    { P0: 1, P1: 0, P2: 0, P3: 0 });
  assert.equal(banner.detailTotal, 1);
  assert.equal(banner.detailHasMore, false);
  assert.equal(banner.alerts[0].id, "early-p0");

  let list = await (await get(
    "/api/admin/platform/ops-alerts?state=open&limit=200")).json();
  assert.equal(list.total, 1);
  assert.equal(list.hasMore, false);
  assert.equal(list.limit, 200);
  assert.equal(list.alerts[0].id, "early-p0");

  // History stays newest-first and reports its own full total:
  // this is exactly the view that used to bury the early P0.
  list = await (await get(
    "/api/admin/platform/ops-alerts?state=all&limit=200")).json();
  assert.equal(list.total, 201);
  assert.equal(list.hasMore, true);
  assert.equal(list.alerts.length, 200);
  assert.equal(list.alerts[0].id, "bulk-199");

  // Flip the 200 to unclosed P2 (half acked: open = firing+acked).
  await db.prepare(`UPDATE platform_ops_alerts
    SET state = CASE WHEN CAST(substr(id, 6) AS INTEGER) % 2 = 0
      THEN 'acked' ELSE 'firing' END, resolved_at = NULL
    WHERE id LIKE 'bulk-%'`).run();
  banner = await (await get(
    "/api/admin/platform/ops-alerts/banner")).json();
  assert.equal(banner.redCount + banner.yellowCount, 201);
  assert.equal(banner.yellowCount, 200);
  assert.equal(banner.openCount, 201);
  assert.equal(banner.highestSeverity, "P0");
  assert.deepEqual(banner.severityCounts,
    { P0: 1, P1: 0, P2: 200, P3: 0 });
  // Detail truncates at 20, totals do not.
  assert.equal(banner.alerts.length, 20);
  assert.equal(banner.detailTotal, 201);
  assert.equal(banner.detailHasMore, true);
  assert.equal(banner.alerts[0].id, "early-p0");

  list = await (await get(
    "/api/admin/platform/ops-alerts?state=open&limit=200")).json();
  assert.equal(list.total, 201);
  assert.equal(list.hasMore, true);
  assert.equal(list.alerts.length, 200);
  assert.equal(list.alerts[0].id, "early-p0");
  assert.equal(list.alerts[1].id, "bulk-000");
  // Same filter scope for total even at limit=1, and kind narrows it.
  list = await (await get(
    "/api/admin/platform/ops-alerts?state=open&limit=1")).json();
  assert.equal(list.total, 201);
  assert.equal(list.hasMore, true);
  assert.equal(list.alerts[0].id, "early-p0");
  list = await (await get(
    "/api/admin/platform/ops-alerts?state=open&kind=metering_gap&limit=200"))
    .json();
  assert.equal(list.total, 200);
  assert.equal(list.hasMore, false);

  // P3 and delivery failure are counted separately, never folded
  // into the P0-P2 card number or the 20-row detail.
  await insert({
    id: "p3-note", kind: "node_quota", severity: "P3",
    state: "firing", firstFiredAt: T0 - 60_000,
    payload: { deliveryFailed: true },
  }).run();
  banner = await (await get(
    "/api/admin/platform/ops-alerts/banner")).json();
  assert.equal(banner.redCount + banner.yellowCount, 201);
  assert.equal(banner.p3Count, 1);
  assert.equal(banner.openCount, 202);
  assert.equal(banner.severityCounts.P3, 1);
  assert.equal(banner.deliveryFailedCount, 1);
  assert.equal(typeof banner.evaluatorStale, "boolean");
  assert.ok(banner.alerts.every((a) => a.severity !== "P3"));
  list = await (await get(
    "/api/admin/platform/ops-alerts?state=open&limit=200")).json();
  assert.equal(list.total, 202);
  assert.equal(list.alerts[0].id, "early-p0");
});

test("1B open sort: severity, first-fired asc, id asc tiebreak", async (t) => {
  const { db, get, insert } = await adminApiSetup(t);
  await db.batch([
    insert({ id: "p3-first", kind: "node_quota", severity: "P3",
      state: "firing", firstFiredAt: T0 }),
    insert({ id: "p2-early", kind: "metering_gap", severity: "P2",
      state: "acked", firstFiredAt: T0 + 60_000 }),
    insert({ id: "p1-b", kind: "collector_stall", severity: "P1",
      state: "firing", firstFiredAt: T0 + 120_000 }),
    insert({ id: "p1-a", kind: "collector_stall", severity: "P1",
      state: "firing", firstFiredAt: T0 + 120_000 }),
    insert({ id: "p0-late", kind: "collector_stall", severity: "P0",
      state: "firing", firstFiredAt: T0 + 180_000 }),
  ]);
  const list = await (await get(
    "/api/admin/platform/ops-alerts?state=open&limit=200")).json();
  assert.deepEqual(list.alerts.map((a) => a.id),
    ["p0-late", "p1-a", "p1-b", "p2-early", "p3-first"]);
  assert.equal(list.total, 5);
  assert.equal(list.hasMore, false);
  const banner = await (await get(
    "/api/admin/platform/ops-alerts/banner")).json();
  assert.equal(banner.highestSeverity, "P0");
  assert.equal(banner.alerts[0].id, "p0-late");
});

test("1B metering detail: payload fields, duration basis, unknowns stay null", async (t) => {
  const { db, get, insert } = await adminApiSetup(t);
  await db.batch([
    insert({
      id: "gap-day1", kind: "metering_gap", severity: "P2",
      state: "firing", firstFiredAt: T0,
      payload: {
        channelRef: "vless-reality", beijingDay: "2026-12-29",
        maxGapMinutes: 2, affectedCredentials: 7,
        waivedUploadBytes: 111, waivedDownloadBytes: null,
        waivedUnknownEvents: 1,
      },
    }),
    insert({
      id: "gap-day2", kind: "metering_gap", severity: "P2",
      state: "firing", firstFiredAt: T0 + 86_400_000,
      payload: {
        channelRef: "vless-reality", beijingDay: "2026-12-30",
        maxGapMinutes: null, affectedCredentials: 3,
        waivedUploadBytes: null, waivedDownloadBytes: null,
        waivedUnknownEvents: 2,
      },
    }),
    insert({
      id: "gap-done", kind: "metering_gap", severity: "P2",
      state: "resolved", firstFiredAt: T0,
      resolvedAt: T0 + 3_600_000,
      payload: { channelRef: "vless-reality", beijingDay: "2026-12-28" },
    }),
  ]);
  // Cross-day same-channel rows are both kept, oldest first.
  const now = T0 + 16.5 * 3_600_000;
  const list = await (await get(
    "/api/admin/platform/ops-alerts?state=open&kind=metering_gap&limit=200",
    now)).json();
  assert.deepEqual(list.alerts.map((a) => a.id), ["gap-day1", "gap-day2"]);
  const [day1, day2] = list.alerts;
  assert.equal(day1.payload.beijingDay, "2026-12-29");
  assert.equal(day1.payload.channelRef, "vless-reality");
  assert.equal(day1.payload.maxGapMinutes, 2);
  assert.equal(day1.payload.affectedCredentials, 7);
  assert.equal(day1.payload.waivedUploadBytes, 111);
  // Unknown waived bytes / gap stay null, never a fabricated 0 and
  // never the open duration substituted for the longest gap.
  assert.equal(day1.payload.waivedDownloadBytes, null);
  assert.equal(day2.payload.maxGapMinutes, null);
  assert.equal(day2.payload.waivedUploadBytes, null);
  // durationMs on an open alert is time since first fired, which
  // is a different number from payload.maxGapMinutes.
  assert.equal(day1.durationMs, 16.5 * 3_600_000);
  assert.equal(day1.durationBasis, "since_first_fired");
  const done = await (await get(
    "/api/admin/platform/ops-alerts?state=resolved&kind=metering_gap",
    now)).json();
  assert.equal(done.alerts[0].durationMs, 3_600_000);
  assert.equal(done.alerts[0].durationBasis, "first_fired_to_resolved");
  assert.equal(done.total, 1);
  assert.equal(done.hasMore, false);
});

test("1B relay whitelist: state/limit pass, total is not a query param", () => {
  assert.equal(resolveRelayOpsAlertRoute(
    "/api/read/v1/admin/platform/ops-alerts",
    "?state=open&limit=200").workerPath,
  "/api/admin/platform/ops-alerts?state=open&limit=200");
  assert.equal(resolveRelayOpsAlertRoute(
    "/api/read/v1/admin/platform/ops-alerts",
    "?state=open&subject=node-vultr-jp-01&limit=200").workerPath,
  "/api/admin/platform/ops-alerts?state=open&subject=node-vultr-jp-01&limit=200");
  // total/hasMore are response fields; a client sending them as
  // query params is outside the whitelist and rejected, not
  // silently swallowed.
  assert.equal(resolveRelayOpsAlertRoute(
    "/api/read/v1/admin/platform/ops-alerts", "?state=open&total=1"), null);
  assert.equal(resolveRelayOpsAlertRoute(
    "/api/read/v1/admin/platform/ops-alerts", "?state=open&limit=201"), null);
});
