// Ops alert evaluators (alarm system phase 1, 2026-12-29).
//
// Rules landed in phase 1 (report 一期 list):
//   * payment_gateway: WeChat / Alipay monitored separately.
//     Signal = order stuck without an entry and carrying a
//     sanitized provider/http failure shape (provider_order_ref
//     'diag-*', written by obtainEntryAndMarkReady). entry_ready
//     (and every state past it) counts as success; pending/expired
//     without a diag shape is a user who did not pay, not a gateway
//     failure; business rejections (e.g. WeChat amount policy)
//     throw before any diag shape is persisted, so they never
//     count. Threshold: 15-min window, trailing consecutive
//     failures >= 3, samples >= 3, failure rate >= 50%. One channel
//     = P1, both channels merge into one P0. Recovery: >= 2
//     entry_ready successes since firing, or 15 min with no new
//     failure. Backend probe attempts (2026-12-31,
//     payment-probe.mjs) never write orders, so this caliber is
//     real orders only; probe health alerts separately as
//     payment_probe. Legacy browser-inspection orders already in
//     the table still count like real ones until they age out.
//   * node_degraded delivery: skeleton flips write the outbox row;
//     this module connects it to Telegram (sole owned node = P0,
//     otherwise P1), re-notifies, and sends the recovery notice
//     after the skeleton resolves the row on promote/retire.
//   * collector_stall / node_quota: evaluated by the metering tick
//     through the same reconcile engine (owned kinds there).
//   * certificate_expiry: reads platform_certificate_expiry
//     (0046, written by the external probe -- see
//     ops-health-signals.mjs). 14/7 days out fires P2, 3 days or
//     expired escalates the same alert to P1; no rows keeps the
//     phase-1 skipped/unknown + no_certificate_expiry_source.
//   * evaluator self-monitoring: every unified tick writes a
//     heartbeat row. A dead evaluator cannot alert about itself, so
//     staleness is derived live by the Admin banner/health API from
//     the heartbeat table (red while stale), and the first tick
//     after a >15-min gap records an evaluator_stall incident and
//     notifies 「曾停摆已恢复」. External watchdog (Muse 巡检) remains
//     the out-of-band catcher; this design is stated, not hidden.
//   * P2 daily digest: one merged Telegram summary per Beijing day
//     (from 09:00), firing P2s plus P2s resolved in the last 24h.
//
// Every evaluator is try-isolated by the tick: one rule throwing
// never blocks the others or any business path (scheduled only).

import {
  hasOpsAlertPhase1Columns, notifyOpsAlert, parseAlertPayload,
  reconcileOpsAlerts, shouldNotifyOpsAlert,
} from "./ops-alerts.mjs";
import { errorShapeOf } from "./structured-log.mjs";
import { log } from "./structured-log.mjs";
import {
  certificateCoverage, certificateExpiryRows, certificateHealth,
  certificateVerdict, expectedCertificateDomains,
  subscriptionHeartbeatEvidence, subscriptionLightState,
  subscriptionRenderWindow,
} from "./ops-health-signals.mjs";

export const PAYMENT_CHANNELS = Object.freeze(["wechat_pay", "alipay"]);
export const PAYMENT_WINDOW_MS = 15 * 60_000;
export const EVALUATOR_STALE_MS = 15 * 60_000;
const SUCCESS_STATES = new Set([
  "entry_ready", "pending", "payment_verified", "credited",
  "reconciliation_required",
]);

export function classifyPaymentOrder(row) {
  const ref = row?.provider_order_ref ?? null;
  const diag = typeof ref === "string" && ref.startsWith("diag-");
  if (SUCCESS_STATES.has(row?.status)) return "success";
  if (diag) return "failure";
  if (ref && (row.status === "expired"
      || row.status === "failed_no_charge")) return "success";
  return "ignored";
}

// Human shape from a diag ref: diag-http502-... / diag-provider-
// code400-... / diag-fetch-... Never echoes the full ref.
export function paymentFailureShapeText(diagRef) {
  if (typeof diagRef !== "string") return null;
  const http = /^diag-http(\d{3})-/.exec(diagRef);
  if (http) return `上游 ${http[1]}`;
  const provider = /^diag-provider-code([A-Za-z0-9._:-]{1,12})-/.exec(diagRef);
  if (provider) return `上游拒绝，代码 ${provider[1]}`;
  if (diagRef.startsWith("diag-fetch-")) return "上游连接失败";
  if (diagRef.startsWith("diag-invalid_json-")) return "上游返回异常";
  return "上游出码失败";
}

// Pure per-channel window verdict (unit-tested).
export function evaluatePaymentChannel(orders, now) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const windowStart = atMs - PAYMENT_WINDOW_MS;
  const classified = orders
    .map((row) => ({ row, kind: classifyPaymentOrder(row) }))
    .filter((entry) => entry.kind !== "ignored")
    .sort((a, b) => Date.parse(a.row.created_at)
      - Date.parse(b.row.created_at));
  const inWindow = classified.filter(
    (entry) => Date.parse(entry.row.created_at) >= windowStart);
  const failures = inWindow.filter((e) => e.kind === "failure");
  const successes = inWindow.filter((e) => e.kind === "success");
  let trailingFailures = 0;
  for (let i = inWindow.length - 1; i >= 0; i -= 1) {
    if (inWindow[i].kind !== "failure") break;
    trailingFailures += 1;
  }
  const samples = failures.length + successes.length;
  const failureRate = samples ? failures.length / samples : 0;
  const firing = trailingFailures >= 3 && samples >= 3
    && failureRate >= 0.5;
  const lastFailure = failures.at(-1)?.row ?? null;
  return {
    firing,
    windowFailures: failures.length,
    windowSuccesses: successes.length,
    trailingFailures,
    failureRate,
    firstFailureAt: failures[0]?.row.created_at ?? null,
    lastFailureAt: lastFailure?.created_at ?? null,
    failureShapeText: paymentFailureShapeText(
      lastFailure?.provider_order_ref),
    lastFailureShape: lastFailure?.provider_order_ref ?? null,
  };
}

async function paymentOrdersSince(db, sinceIso) {
  const { results } = await db.prepare(
    `SELECT payment_order_ref, payment_method, status,
            provider_order_ref, created_at, updated_at
       FROM platform_payment_orders
      WHERE payment_method IN ('wechat_pay', 'alipay')
        AND created_at >= ?
      ORDER BY created_at`,
  ).bind(sinceIso).all();
  return results ?? [];
}

export async function evaluatePaymentGatewayAlerts({
  db, env = {}, now = new Date(), fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  // 24h of orders covers the window, recovery counting and the
  // no-new-failure check for any alert fired within a day.
  const orders = await paymentOrdersSince(
    db, new Date(at.getTime() - 24 * 3600_000).toISOString());
  const byChannel = Object.fromEntries(PAYMENT_CHANNELS.map((channel) => [
    channel, orders.filter((row) => row.payment_method === channel),
  ]));
  const verdicts = Object.fromEntries(PAYMENT_CHANNELS.map((channel) => [
    channel, evaluatePaymentChannel(byChannel[channel], at),
  ]));
  const open = (await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE kind = 'payment_gateway'
        AND state IN ('firing', 'acked')`).all()
    .then((r) => r.results)) ?? [];
  const openByKey = new Map(open.map((row) => [row.alert_key, row]));

  // Recovery gate: a firing channel stays desired (held) until
  // >=2 successes since it fired or 15 min without a new failure,
  // even if the 15-min window no longer meets the fire threshold.
  const channelActive = {};
  for (const channel of PAYMENT_CHANNELS) {
    const verdict = verdicts[channel];
    if (verdict.firing) { channelActive[channel] = true; continue; }
    const existing = openByKey.get(`payment_gateway:${channel}`)
      ?? openByKey.get("payment_gateway:both");
    if (!existing) { channelActive[channel] = false; continue; }
    const successesSinceFire = byChannel[channel].filter((row) =>
      classifyPaymentOrder(row) === "success"
      && Date.parse(row.created_at) >= Date.parse(existing.first_fired_at)
    ).length;
    const lastFailureAt = byChannel[channel]
      .filter((row) => classifyPaymentOrder(row) === "failure")
      .at(-1)?.created_at ?? null;
    const quietMs = lastFailureAt
      ? at.getTime() - Date.parse(lastFailureAt) : Infinity;
    channelActive[channel] = !(successesSinceFire >= 2
      || quietMs >= PAYMENT_WINDOW_MS);
  }

  const desired = [];
  const silentResolveKeys = new Set();
  // Ack inheritance carries what the confirmation covered
  // (severity + channels): an acked dual P0 splitting to a
  // single keeps the confirmation, but an acked single P1
  // expanding to the dual P0 is an escalation -- reconcile
  // re-notifies it once instead of inheriting silently.
  const ackInheritFrom = (...keys) => {
    for (const key of keys) {
      const row = openByKey.get(key);
      if (row?.state === "acked" && row.acked_by) {
        let payload = {};
        try { payload = JSON.parse(row.payload_json ?? "{}"); } catch { /* legacy */ }
        return {
          ackedBy: row.acked_by,
          ackedAt: row.acked_at,
          coveredSeverity: payload.ack?.severity ?? row.severity,
          coveredChannels: Array.isArray(payload.ack?.channels)
            ? payload.ack.channels
            : Array.isArray(payload.channels) ? payload.channels
              : key === "payment_gateway:both" ? [...PAYMENT_CHANNELS]
                : [key.replace("payment_gateway:", "")],
          history: Array.isArray(payload.ackHistory)
            ? payload.ackHistory : [],
          inheritedFrom: key,
        };
      }
    }
    return null;
  };
  const active = PAYMENT_CHANNELS.filter((c) => channelActive[c]);
  if (active.length === 2) {
    // Dual-channel merge: singles absorbed silently into one P0.
    silentResolveKeys.add("payment_gateway:wechat_pay");
    silentResolveKeys.add("payment_gateway:alipay");
    desired.push({
      alertKey: "payment_gateway:both",
      kind: "payment_gateway",
      subjectRef: "payment:both",
      severity: "P0",
      ackInherit: ackInheritFrom(
        "payment_gateway:wechat_pay", "payment_gateway:alipay"),
      payload: {
        channels: [...PAYMENT_CHANNELS],
        windowFailures: verdicts.wechat_pay.windowFailures
          + verdicts.alipay.windowFailures,
        windowSuccesses: verdicts.wechat_pay.windowSuccesses
          + verdicts.alipay.windowSuccesses,
        failureShapeText: verdicts.wechat_pay.failureShapeText
          ?? verdicts.alipay.failureShapeText,
        affectedOrders: verdicts.wechat_pay.windowFailures
          + verdicts.alipay.windowFailures,
        perChannel: Object.fromEntries(PAYMENT_CHANNELS.map((c) => [c, {
          windowFailures: verdicts[c].windowFailures,
          windowSuccesses: verdicts[c].windowSuccesses,
          failureRate: verdicts[c].failureRate,
          lastFailureShape: verdicts[c].lastFailureShape,
        }])),
      },
    });
  } else {
    if (openByKey.has("payment_gateway:both") && active.length === 1) {
      // Downgrading from dual to single: resolve the P0 silently,
      // the surviving single P1 carries the notice.
      silentResolveKeys.add("payment_gateway:both");
    }
    for (const channel of active) {
      const other = PAYMENT_CHANNELS.find((c) => c !== channel);
      desired.push({
        alertKey: `payment_gateway:${channel}`,
        kind: "payment_gateway",
        subjectRef: `payment:${channel}`,
        severity: "P1",
        ackInherit: ackInheritFrom("payment_gateway:both"),
        payload: {
          channel,
          channels: [channel],
          windowFailures: verdicts[channel].windowFailures,
          windowSuccesses: verdicts[channel].windowSuccesses,
          failureRate: verdicts[channel].failureRate,
          firstFailureAt: verdicts[channel].firstFailureAt,
          lastFailureAt: verdicts[channel].lastFailureAt,
          failureShapeText: verdicts[channel].failureShapeText,
          lastFailureShape: verdicts[channel].lastFailureShape,
          affectedOrders: verdicts[channel].windowFailures,
          otherChannelState: verdicts[other].firing
            ? "failing" : "normal",
        },
      });
    }
  }
  const result = await reconcileOpsAlerts({
    db, env, desired, ownedKinds: ["payment_gateway"], now: at,
    fetchFn, silentResolveKeys,
  });
  return { ...result, verdicts };
}

// Connect skeleton node_degraded rows to delivery + recovery.
// Severity: the sole owned node (only one not disabled/retired in
// the skeleton) is P0, otherwise P1.
export async function syncNodeDegradedAlerts({
  db, env = {}, now = new Date(), fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  let ownedCount = null;
  try {
    const row = await db.prepare(
      `SELECT COUNT(*) AS n FROM platform_node_skeleton
        WHERE state NOT IN ('disabled', 'retired')`).first();
    ownedCount = row?.n ?? null;
  } catch { ownedCount = null; }
  const severity = ownedCount === 1 ? "P0" : "P1";
  const open = (await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE kind = 'node_degraded'
        AND state IN ('firing', 'acked')`).all()
    .then((r) => r.results)) ?? [];
  const phase1 = await hasOpsAlertPhase1Columns(db);
  let notified = 0;
  for (const row of open) {
    const merged = { ...row, severity: row.severity ?? severity };
    if (phase1 && (row.severity !== severity || !row.subject_ref)) {
      await db.batch([db.prepare(
        `UPDATE platform_ops_alerts
            SET severity = ?, subject_ref = COALESCE(subject_ref, node_ref),
                last_evaluated_at = ?
          WHERE id = ?`,
      ).bind(severity, at.toISOString(), row.id)]);
    }
    if (shouldNotifyOpsAlert(
      { ...merged, severity }, at)) {
      const result = await notifyOpsAlert({
        db, env, alert: { ...merged, severity }, now: at, fetchFn,
      });
      if (result.sent) notified += 1;
    }
  }
  // Recovery sweep: skeleton resolves on promote/retire without a
  // notice; send it here once (payload flag), within 24h.
  const resolved = (await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE kind = 'node_degraded' AND state = 'resolved'
        AND resolved_at > ? AND notify_count > 0`,
  ).bind(new Date(at.getTime() - 24 * 3600_000).toISOString()).all()
    .then((r) => r.results)) ?? [];
  for (const row of resolved) {
    const payload = parseAlertPayload(row.payload_json);
    if (payload.recoveryNotifiedAt) continue;
    // Failed recovery notice backs off 60 min between rounds.
    if (payload.recoveryAttemptAt
        && at.getTime() - Date.parse(payload.recoveryAttemptAt)
          < 60 * 60_000) continue;
    const result = await notifyOpsAlert({
      db, env, alert: row, now: at, fetchFn, recovery: true,
    });
    if (result.sent) notified += 1;
  }
  return { open: open.length, notified, severity };
}

// Certificate expiry (0046) + collection coverage (0050, A
// batch): one expiry alert per domain, desired while inside 14
// days; severity escalates P2 -> P1 at 3 days / expired on the
// same alert_key, so threshold crossings never
// resolve-and-refire as a fake recovery. Renewal (probe writes
// a later not_after) drops it from desired and the engine sends
// the recovery notice. No table / no rows: skipped with the
// phase-1 reason, and -- critically -- no reconcile call, so a
// missing source can never resolve a firing certificate alert
// on an empty guess. Both kinds are in silent observe mode by
// default (OPS_ALERT_OBSERVE_KINDS) until the >= 7-day
// observation period is reviewed and switched off.
export async function evaluateCertificateExpiryAlerts({
  db, env = {}, now = new Date(), fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  const rows = await certificateExpiryRows(db);
  if (!rows || rows.length === 0) {
    return { skipped: "no_certificate_expiry_source" };
  }
  const desired = [];
  for (const row of rows) {
    const verdict = certificateVerdict(row, at);
    if (!verdict.firing) continue;
    desired.push({
      alertKey: `certificate_expiry:${row.domain}`,
      kind: "certificate_expiry",
      subjectRef: row.domain,
      severity: verdict.severity,
      payload: {
        domain: row.domain,
        notAfter: row.not_after,
        checkedAt: row.checked_at,
        daysLeft: verdict.daysLeft,
        thresholdDays: verdict.thresholdDays,
        expired: verdict.expired,
      },
    });
  }
  // Collection health is a separate desired alert: once any
  // probe data exists, missing expected domains, stale checks
  // (>13h, i.e. two missed 6h cycles + grace) or >= 3
  // consecutive probe failures mean coverage is incomplete.
  // It resolves only on fresh complete coverage -- deleting
  // rows or the probe going silent keeps it firing (rows empty
  // returns skipped above and never reconciles), so recovery
  // cannot be fabricated by data disappearing.
  const coverage = certificateCoverage(rows, {
    now: at, expectedDomains: expectedCertificateDomains(env),
  });
  if (!coverage.complete || coverage.failing.length > 0) {
    desired.push({
      alertKey: "certificate_collection:coverage",
      kind: "certificate_collection",
      subjectRef: "certificate_collection",
      severity: "P2",
      payload: {
        missing: coverage.missing,
        stale: coverage.stale,
        failing: coverage.failing,
        expected: coverage.expected,
        staleThresholdHours: coverage.staleThresholdHours,
      },
    });
  }
  const result = await reconcileOpsAlerts({
    db, env, desired,
    ownedKinds: ["certificate_expiry", "certificate_collection"],
    now: at, fetchFn,
  });
  return { ...result, domains: rows.length, coverage };
}

// P2 daily digest (Beijing day, from 09:00, once per day).
export async function sendP2DigestIfDue({
  db, env = {}, now = new Date(), fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  const beijing = new Date(at.getTime() + 8 * 3600_000);
  const beijingDay = beijing.toISOString().slice(0, 10);
  if (beijing.getUTCHours() < 9) return { sent: false, reason: "before_0900" };
  const marker = await db.prepare(
    `SELECT * FROM platform_ops_evaluator_heartbeats
      WHERE evaluator_key = 'p2_digest'`).first().catch(() => null);
  const markerDetail = marker
    ? parseAlertPayload(marker.detail_json) : {};
  if (markerDetail.beijingDay === beijingDay && markerDetail.sentAt) {
    return { sent: false, reason: "already_sent_today" };
  }
  if (markerDetail.lastAttemptAt
      && at.getTime() - Date.parse(markerDetail.lastAttemptAt)
        < 60 * 60_000) {
    return { sent: false, reason: "digest_backoff" };
  }
  const firing = ((await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE severity = 'P2' AND state IN ('firing', 'acked')
      ORDER BY first_fired_at`).all().then((r) => r.results)) ?? [])
    .filter((row) => !parseAlertPayload(row.payload_json).observe);
  const resolved = ((await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE severity = 'P2' AND state = 'resolved' AND resolved_at > ?
      ORDER BY resolved_at`,
  ).bind(new Date(at.getTime() - 24 * 3600_000).toISOString()).all()
    .then((r) => r.results)) ?? [])
    .filter((row) => !parseAlertPayload(row.payload_json).observe);
  if (firing.length === 0 && resolved.length === 0) {
    return { sent: false, reason: "nothing_to_report" };
  }
  const { deliverOpsAlertText, formatOpsAlertText } = await import(
    "./ops-alerts.mjs");
  const lines = [`【P2 日报】${beijingDay} 需处理不紧急的事项 ${firing.length} 条：`];
  for (const row of firing) {
    lines.push(`- ${formatOpsAlertText(row, env).split("\n")[0]}`);
  }
  if (resolved.length > 0) {
    lines.push(`过去 24 小时已恢复 ${resolved.length} 条。`);
  }
  const result = await deliverOpsAlertText(env, lines.join("\n"), {
    fetchFn, idempotencyKey: `ops-p2-digest:${beijingDay}`,
  });
  // Marker on every attempt (sent or not): failures and
  // unconfigured channels retry at most hourly, never every tick.
  await db.batch([db.prepare(
    `INSERT INTO platform_ops_evaluator_heartbeats
       (evaluator_key, last_evaluated_at, last_success_at, detail_json)
     VALUES ('p2_digest', ?, ?, ?)
     ON CONFLICT(evaluator_key) DO UPDATE SET
       last_evaluated_at = excluded.last_evaluated_at,
       last_success_at = CASE WHEN excluded.last_success_at IS NOT NULL
         THEN excluded.last_success_at
         ELSE platform_ops_evaluator_heartbeats.last_success_at END,
       detail_json = excluded.detail_json`,
  ).bind(at.toISOString(), result.sent ? at.toISOString() : null,
    JSON.stringify({
      beijingDay, lastAttemptAt: at.toISOString(),
      deliveryState: result.deliveryState,
      ...(result.sent ? { sentAt: at.toISOString() } : {}),
    }))]).catch(() => {});
  return { sent: result.sent, firing: firing.length,
    resolved: resolved.length, deliveryState: result.deliveryState };
}

async function recordEvaluatorIncident({ db, env, now, fetchFn, gapMs, lastAt }) {
  const atIso = now.toISOString();
  const id = `opsalert_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
  const row = {
    id,
    alert_key: `evaluator_stall:ops_tick:${lastAt}`,
    kind: "evaluator_stall",
    node_ref: null,
    subject_ref: "evaluator:ops_tick",
    severity: "P1",
    state: "resolved",
    first_fired_at: new Date(Date.parse(lastAt) + EVALUATOR_STALE_MS)
      .toISOString(),
    resolved_at: atIso,
    last_notified_at: null,
    notify_count: 0,
    delivery_state: "pending",
    payload_json: JSON.stringify({
      gapMinutes: Math.round(gapMs / 60_000),
      lastEvaluatedAt: lastAt,
    }),
  };
  await db.batch([db.prepare(
    `INSERT INTO platform_ops_alerts
       (id, alert_key, kind, node_ref, subject_ref, severity, state,
        first_fired_at, resolved_at, delivery_state, payload_json)
     VALUES (?, ?, ?, NULL, ?, 'P1', 'resolved', ?, ?, 'pending', ?)
     ON CONFLICT(alert_key) WHERE state IN ('firing', 'acked')
     DO NOTHING`,
  ).bind(row.id, row.alert_key, row.kind, row.subject_ref,
    row.first_fired_at, row.resolved_at, row.payload_json)]);
  const result = await notifyOpsAlert({
    db, env, alert: row, now, fetchFn, recovery: true,
  });
  return result.sent;
}

// Unified phase-1 tick. Caller (scheduled) owns gating + epoch
// fencing; db here is already fenced. Each rule is isolated.
export async function evaluateOpsAlertsTick({
  db, env = {}, now = new Date(), fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  const started = Date.now();
  if (!(await hasOpsAlertPhase1Columns(db))) {
    log("warn", "ops_alert_tick_skipped_pre_0040", {
      subjectRef: "evaluator:ops_tick",
    });
    return { evaluatedAt: at.toISOString(), skipped: "pre_0040" };
  }
  const previous = await db.prepare(
    `SELECT * FROM platform_ops_evaluator_heartbeats
      WHERE evaluator_key = 'ops_tick'`).first().catch(() => null);
  const results = {};
  const run = async (name, fn) => {
    try {
      results[name] = await fn();
    } catch (error) {
      results[name] = {
      error: error?.code ?? "evaluator_failed",
      errorShape: errorShapeOf(error),
    };
      log("error", "ops_alert_evaluator_failed", {
        subjectRef: `evaluator:${name}`, errorShape: error,
      });
    }
  };
  await run("payment", () => evaluatePaymentGatewayAlerts({
    db, env, now: at, fetchFn,
  }));
  await run("node_degraded", () => syncNodeDegradedAlerts({
    db, env, now: at, fetchFn,
  }));
  await run("metering_health", async () => {
    const { evaluateMeteringHealth } = await import("./metering-health.mjs");
    return evaluateMeteringHealth({ db, env, now: at, fetchFn });
  });
  await run("node_rate_policy", async () => {
    const { syncRatePolicyAlerts } = await import("./node-rate-policy.mjs");
    return syncRatePolicyAlerts({ db, env, now: at, fetchFn });
  });
  await run("certificate", () => evaluateCertificateExpiryAlerts({
    db, env, now: at, fetchFn,
  }));
  await run("node_latency", async () => {
    const { evaluateNodeLatencyAlerts } = await import(
      "./ops-latency.mjs");
    return evaluateNodeLatencyAlerts({ db, env, now: at, fetchFn });
  });
  await run("p2_digest", () => sendP2DigestIfDue({
    db, env, now: at, fetchFn,
  }));
  let incidentNotified = false;
  if (previous?.last_evaluated_at) {
    const gapMs = at.getTime() - Date.parse(previous.last_evaluated_at);
    if (gapMs > EVALUATOR_STALE_MS) {
      await run("evaluator_incident", async () => {
        incidentNotified = await recordEvaluatorIncident({
          db, env, now: at, fetchFn, gapMs,
          lastAt: previous.last_evaluated_at,
        });
        return { gapMinutes: Math.round(gapMs / 60_000), incidentNotified };
      });
    }
  }
  const anyError = Object.values(results).some((r) => r?.error);
  await db.batch([db.prepare(
    `INSERT INTO platform_ops_evaluator_heartbeats
       (evaluator_key, last_evaluated_at, last_success_at, detail_json)
     VALUES ('ops_tick', ?, ?, ?)
     ON CONFLICT(evaluator_key) DO UPDATE SET
       last_evaluated_at = excluded.last_evaluated_at,
       last_success_at = CASE WHEN excluded.last_success_at IS NOT NULL
         THEN excluded.last_success_at
         ELSE platform_ops_evaluator_heartbeats.last_success_at END,
       detail_json = excluded.detail_json`,
  ).bind(at.toISOString(), anyError ? null : at.toISOString(),
    JSON.stringify({
      payment: results.payment?.open ?? null,
      certificate: results.certificate,
      errors: Object.fromEntries(Object.entries(results)
        .filter(([, r]) => r?.error)
        .map(([name, r]) => [name, r.errorShape ?? r.error])),
    }))]);
  log("info", "ops_alert_tick", {
    subjectRef: "evaluator:ops_tick",
    durationMs: Date.now() - started,
    paymentOpen: results.payment?.open?.length ?? null,
    nodeDegradedOpen: results.node_degraded?.open ?? null,
  });
  return { evaluatedAt: at.toISOString(), results };
}

// ---- health data (Admin five lights + payment channels) -------------
export async function paymentChannelHealth(db, now = new Date()) {
  const at = now instanceof Date ? now : new Date(now);
  const orders = await paymentOrdersSince(
    db, new Date(at.getTime() - 24 * 3600_000).toISOString());
  const open = (await db.prepare(
    `SELECT alert_key, severity, state FROM platform_ops_alerts
      WHERE kind = 'payment_gateway'
        AND state IN ('firing', 'acked')`).all()
    .then((r) => r.results)) ?? [];
  const openKeys = new Set(open.map((row) => row.alert_key));
  const channels = {};
  for (const channel of PAYMENT_CHANNELS) {
    const mine = orders.filter((row) => row.payment_method === channel);
    const stats = (windowMs) => {
      const since = at.getTime() - windowMs;
      const rows = mine.filter(
        (row) => Date.parse(row.created_at) >= since);
      const successes = rows.filter(
        (row) => classifyPaymentOrder(row) === "success").length;
      const failures = rows.filter(
        (row) => classifyPaymentOrder(row) === "failure").length;
      const samples = successes + failures;
      return {
        successes, failures, samples,
        successRate: samples ? successes / samples : null,
      };
    };
    const lastSuccess = mine
      .filter((row) => classifyPaymentOrder(row) === "success").at(-1);
    const firing = openKeys.has(`payment_gateway:${channel}`)
      || openKeys.has("payment_gateway:both");
    const lastHour = stats(3600_000);
    channels[channel] = {
      channel,
      state: firing ? "firing"
        : lastHour.samples === 0 && stats(24 * 3600_000).samples === 0
          ? "unknown"
          : lastHour.failures > 0 && lastHour.successes === 0
            ? "degraded" : "ok",
      lastHour,
      last24h: stats(24 * 3600_000),
      lastSuccessAt: lastSuccess?.created_at ?? null,
    };
  }
  return channels;
}

async function maxIso(db, sql, binds = []) {
  try {
    const row = await db.prepare(sql).bind(...binds).first();
    return row?.v ?? null;
  } catch { return null; }
}

export const NODE_HEARTBEAT_FRESH_MS = 15 * 60_000;

// Pure node-light verdict (unit-tested). Priority: degraded red
// beats any green proof; skeleton ready + fresh heartbeat_at
// greens on the strong signal; a fresh collector heartbeat
// greens on the labelled fallback; anything else is unknown.
export function nodeLightVerdict({
  counts = {}, readyHeartbeatAt = null,
  collectorHeartbeatAt = null, degradedOpen = 0,
  now = new Date(),
} = {}) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const fresh = (iso) => {
    const ms = iso ? Date.parse(iso) : NaN;
    // Small future skew tolerated; a far-future stamp is bad
    // data, not proof of life.
    return Number.isFinite(ms)
      && atMs - ms <= NODE_HEARTBEAT_FRESH_MS
      && ms - atMs <= NODE_HEARTBEAT_FRESH_MS;
  };
  const detail = {
    counts,
    readyHeartbeatAt: readyHeartbeatAt ?? null,
    collectorHeartbeatAt: collectorHeartbeatAt ?? null,
    staleThresholdMinutes: NODE_HEARTBEAT_FRESH_MS / 60_000,
  };
  if (degradedOpen > 0 || (counts.degraded ?? 0) > 0) {
    return { state: "red", signal: "node_degraded", ...detail };
  }
  if ((counts.ready ?? 0) > 0 && fresh(readyHeartbeatAt)) {
    return { state: "green", signal: "skeleton_heartbeat", ...detail };
  }
  if (fresh(collectorHeartbeatAt)) {
    return { state: "green", signal: "collector_heartbeat", ...detail };
  }
  return { state: "unknown", signal: null, ...detail };
}

// Five lights, same source as alerts. Subscription reads the
// render heartbeat (0046), login a basic success signal; both
// report explicit unknown without proof -- never fabricated
// green.
export async function opsHealthProjection(db, { now = new Date(), env = {} } = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const atIso = at.toISOString();
  const open = (await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE state IN ('firing', 'acked')
      ORDER BY first_fired_at`).all().then((r) => r.results)) ?? [];
  const byKind = (kind) => open.filter((row) => row.kind === kind);
  const light = (state, detail) => ({ state, ...detail });

  const payment = await paymentChannelHealth(db, at);
  // Real-order failures (payment_gateway) and backend probe
  // failures (payment_probe) both redden the light, but stay
  // separate calibers in the payload/alerts -- probe attempts
  // never enter the real-order statistics above.
  const paymentState = byKind("payment_gateway").length > 0
      || byKind("payment_probe").length > 0 ? "red"
    : Object.values(payment).some((c) => c.state === "degraded") ? "yellow"
      : Object.values(payment).every((c) => c.state === "unknown")
        ? "unknown" : "green";

  // Node light: degraded (skeleton state or open alert) is red.
  // Green needs a fresh heartbeat, never the ready label alone
  // (a ready row whose heartbeat stopped is exactly the false
  // green this fixes): skeleton ready + heartbeat_at within
  // 15 min first, then the collector-heartbeat fallback for
  // nodes the skeleton does not heartbeat for yet (adopted JP),
  // labelled signal=collector_heartbeat so the weaker proof is
  // visible. Neither fresh: unknown, not green and not red.
  let nodeCounts = {};
  let readyHeartbeatAt = null;
  try {
    const { results } = await db.prepare(
      `SELECT state, COUNT(*) AS n, MAX(heartbeat_at) AS heartbeat_at
         FROM platform_node_skeleton GROUP BY state`).all();
    nodeCounts = Object.fromEntries(
      (results ?? []).map((row) => [row.state, row.n]));
    readyHeartbeatAt = (results ?? [])
      .find((row) => row.state === "ready")?.heartbeat_at ?? null;
  } catch {
    // Pre-0039 table, or a skeleton shape without heartbeat_at:
    // counts may still exist; heartbeat proof falls through to
    // the collector fallback below.
    try {
      const { results } = await db.prepare(
        `SELECT state, COUNT(*) AS n FROM platform_node_skeleton
          GROUP BY state`).all();
      nodeCounts = Object.fromEntries(
        (results ?? []).map((row) => [row.state, row.n]));
    } catch { /* table absent: counts stay empty */ }
  }
  const collectorHeartbeatAt = await maxIso(db,
    `SELECT MAX(last_success_at) AS v
       FROM platform_node_collector_heartbeats`);
  const node = nodeLightVerdict({
    counts: nodeCounts,
    readyHeartbeatAt,
    collectorHeartbeatAt,
    degradedOpen: byKind("node_degraded").length,
    now: at,
  });

  const meteringState = byKind("collector_stall").length > 0
      || byKind("metering_sample_stale").length > 0 ? "red"
    : byKind("node_quota").length > 0
      || byKind("metering_gap").length > 0
      || byKind("metering_reconciliation").length > 0 ? "yellow" : null;
  const metering = light(
    meteringState ?? (collectorHeartbeatAt
      && at.getTime() - Date.parse(collectorHeartbeatAt)
        <= EVALUATOR_STALE_MS
      ? "green" : "unknown"),
    { lastSuccessAt: collectorHeartbeatAt });

  // Subscription light reads the render heartbeat (0046): a real
  // subscription yaml rendered <= 6h ago is green, 6-24h yellow,
  // older/absent unknown. First-pull activation is auxiliary
  // annotation only -- it used to green this light for 24h after
  // one link activation even if rendering was broken for
  // everyone else.
  const heartbeatEvidence = await subscriptionHeartbeatEvidence(db);
  const lastRenderAt = heartbeatEvidence?.lastSuccessAt ?? null;
  const renderWindow15m = await subscriptionRenderWindow(db, {
    now: at, windowMs: 15 * 60_000,
  });
  const lastFirstPullActivationAt = await maxIso(db,
    `SELECT MAX(activated_at) AS v FROM platform_subscription_activations
      WHERE state = 'activated'`);
  const subscription = light(
    subscriptionLightState(lastRenderAt, at),
    {
      lastSuccessAt: lastRenderAt,
      signal: "subscription_render_heartbeat",
      lastFirstPullActivationAt,
      // A-batch evidence: freshness + why the heartbeat is or
      // is not landing. window15m.successRate is the reserved
      // 15-minute rate input; the light is still freshness-based
      // until that batch wires the rate into verdicts/alerts.
      heartbeat: {
        lastAttemptAt: heartbeatEvidence?.lastAttemptAt ?? null,
        lastFailureAt: heartbeatEvidence?.lastFailureAt ?? null,
        lastFailureClass:
          heartbeatEvidence?.lastFailureClass ?? null,
        ageMinutes: lastRenderAt
          ? Math.max(0, Math.round(
            (at.getTime() - Date.parse(lastRenderAt)) / 60_000))
          : null,
      },
      window15m: renderWindow15m,
    });

  let lastLogin = null;
  try {
    const row = await db.prepare(
      `SELECT MAX(created_at_ms) AS v FROM platform_desktop_sessions`)
      .first();
    if (row?.v) lastLogin = new Date(row.v).toISOString();
  } catch { lastLogin = null; }
  const login = light(
    lastLogin && at.getTime() - Date.parse(lastLogin) <= 24 * 3600_000
      ? "green" : "unknown",
    { lastSuccessAt: lastLogin, signal: "desktop_session_created" });

  const heartbeat = await db.prepare(
    `SELECT * FROM platform_ops_evaluator_heartbeats
      WHERE evaluator_key = 'ops_tick'`).first().catch(() => null);
  const heartbeatDetail = heartbeat
    ? parseAlertPayload(heartbeat.detail_json) : {};
  const hasErrors = heartbeatDetail.errors
    && Object.keys(heartbeatDetail.errors).length > 0;
  // No heartbeat row at all = tick never enabled (deploy switch
  // still off), which is NOT the same as a dead evaluator; the
  // banner must not sit red forever before enablement. Once rows
  // exist, ok requires a recent SUCCESS (all-rules-throwing ticks
  // update last_evaluated_at but must not read green).
  const evaluatorState = !heartbeat ? "not_enabled"
    : hasErrors ? "error"
      : !heartbeat.last_success_at
        || at.getTime() - Date.parse(heartbeat.last_success_at)
          > EVALUATOR_STALE_MS
        || at.getTime() - Date.parse(heartbeat.last_evaluated_at)
          > EVALUATOR_STALE_MS
        ? "stale" : "ok";

  return {
    schemaVersion: "admin-ops-health/v1",
    generatedAt: atIso,
    lights: {
      payment: light(paymentState, { channels: payment }),
      node,
      metering,
      subscription,
      login,
    },
    evaluator: {
      state: evaluatorState,
      lastEvaluatedAt: heartbeat?.last_evaluated_at ?? null,
      lastSuccessAt: heartbeat?.last_success_at ?? null,
      errors: heartbeatDetail.errors ?? {},
      staleThresholdMinutes: EVALUATOR_STALE_MS / 60_000,
    },
    certificate: certificateHealth(
      await certificateExpiryRows(db), at,
      { expectedDomains: expectedCertificateDomains(env) }),
  };
}
