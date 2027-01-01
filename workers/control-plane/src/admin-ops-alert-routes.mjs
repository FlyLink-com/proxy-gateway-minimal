// Admin ops-alert surface (alarm system phase 1, 2026-12-29).
// Backend API only; the Admin frontend (banner / alert center /
// health lights) consumes these in its own repo.
//
//   GET  /api/admin/platform/ops-alerts
//        ?state=firing|acked|resolved|open|all&kind=&subject=&limit=
//        list incl. resolved history (type/subject/state/started/
//        duration/notify count/delivery state/ack). Unclosed views
//        (open=firing+acked, and firing/acked alone) filter first,
//        then sort P0->P3, first-fired asc, id asc, then truncate
//        to limit, so resolved history or newer low-severity rows
//        can never bury an early P0. History views (resolved/all)
//        stay newest-first. Every list response carries `total`
//        (full count under the same state/kind/subject filter,
//        before truncation), `hasMore` (total > returned rows)
//        and the applied `limit`; total/hasMore are response
//        fields, not query parameters.
//   GET  /api/admin/platform/ops-alerts/banner
//        global banner data over ALL unclosed (firing+acked) rows:
//        P0/P1 redCount, P2 yellowCount, P3 p3Count (listed separately,
//        never in the P0-P2 card number), severityCounts
//        {P0,P1,P2,P3}, highestSeverity (null when none open),
//        openCount, delivery-failed count, evaluator staleness.
//        `alerts` detail is the P0-P2 rows in the same priority
//        order truncated to 20; detailTotal/detailHasMore carry
//        the untruncated P0-P2 scope so the detail length is
//        never mistaken for the total, and severityCounts let a
//        hidden-banner identity notice an upgrade beyond row 20.
//        `level` keeps its legacy meaning (red/yellow/none from
//        red/yellow/evaluator only); P3-only or delivery-failed-
//        only states surface through the separate counts.
//   GET  /api/admin/platform/ops-alerts/health
//        five lights (payment channels/node/metering/subscription/
//        login), same source as the alerts; also carries
//        `costMultiplier` (the admin-cost-multiplier/v1 snake-case
//        projection) because the relay cannot gain the standalone
//        cost-multiplier route file on the Vercel Hobby function
//        cap (#1227 precedent). Same ops.read/node.read gate as
//        that route, so the ride-along widens no access; a
//        multiplier source failure degrades to not_collected
//        nodes and never blanks the lights. Also carries
//        `meteringReconciliation` (daily user-ledger vs NIC
//        detail, admin-metering-reconciliation/v1) for the same
//        relay-cap reason and under the same gate; it likewise
//        degrades to not_collected and never blanks the lights.
//        Also carries `opsTrends` (admin-ops-trends.mjs: last 30
//        Beijing days of user/NIC traffic, payment QR-issuance
//        success rate, latency/packet-loss null until a collector
//        exists) for the same relay-cap reason and under the same
//        gate; missing days/sources degrade to nulls, never 500.
//   GET  /api/admin/platform/ops-alerts/payment-health
//        dual-channel 1h/24h success rate, last success, state
//   POST /api/admin/platform/ops-alerts/:id/ack
//        ack = record who confirmed; stops re-notification, does
//        not close the alert
//
// Authorization: Admin session (in the dispatcher) + ops.read for
// reads (ops-capabilities.mjs; plain admins without a grant get
// nothing), ack additionally requires ops.write + fresh MFA
// (15 min) + the business write gate
// (ADMIN_WRITE_PRODUCTION_ENABLED, default closed) and runs
// through the epoch-fenced D1 batch. Backward compatibility: an
// existing node.read still reads and node.write still acks, so
// introducing the ops domain revokes no prior grant -- but new
// grants should use ops_role/ops_capabilities, which do not carry
// node registration/token issuance power.

import {
  bareError, jsonResponse, nowIso,
} from "./admin-backend-shared.mjs";
import { costMultiplierProjection }
  from "./admin-cost-multiplier-routes.mjs";
import { meteringReconciliationProjection }
  from "./admin-metering-reconciliation.mjs";
import { opsTrendsProjection } from "./admin-ops-trends.mjs";
import { slopeBillingProjection }
  from "./admin-slope-billing-routes.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import {
  NODE_READ, NODE_WRITE, hasNodeCapability, resolveNodeCapabilities,
} from "./node-capabilities.mjs";
import {
  OPS_READ, OPS_WRITE, hasOpsCapability, resolveOpsCapabilities,
} from "./ops-capabilities.mjs";
import {
  ackOpsAlert, isOpsAlertKind, parseAlertPayload,
} from "./ops-alerts.mjs";
import {
  opsHealthProjection, paymentChannelHealth,
} from "./ops-alert-evaluators.mjs";

const ROOT = "/api/admin/platform/ops-alerts";
const MFA_MAX_AGE_MS = 15 * 60_000;

function isFresh(actor, options) {
  const nowMs = Date.parse(nowIso(options));
  return Number.isSafeInteger(actor?.authTime)
    && actor.authTime * 1000 <= nowMs + 60_000
    && nowMs - actor.authTime * 1000 <= MFA_MAX_AGE_MS;
}

export function alertProjection(row, nowMs) {
  const payload = parseAlertPayload(row.payload_json);
  const endMs = row.resolved_at ? Date.parse(row.resolved_at) : nowMs;
  return {
    id: row.id,
    alertKey: row.alert_key,
    kind: row.kind,
    subjectRef: row.subject_ref ?? row.node_ref,
    nodeRef: row.node_ref ?? null,
    severity: row.severity ?? "P1",
    state: row.state,
    firstFiredAt: row.first_fired_at,
    lastEvaluatedAt: row.last_evaluated_at ?? null,
    lastNotifiedAt: row.last_notified_at ?? null,
    lastAttemptAt: row.last_attempt_at ?? null,
    notifyCount: row.notify_count,
    deliveryAttempts: row.delivery_attempts ?? 0,
    deliveryState: row.delivery_state,
    deliveryFailed: payload.deliveryFailed === true,
    ackedBy: row.acked_by ?? null,
    ackedAt: row.acked_at ?? null,
    resolvedAt: row.resolved_at ?? null,
    // durationMs is wall-clock alert age: since first fired for
    // an unclosed alert, first-fired -> resolved for a closed
    // one (durationBasis says which). It is NOT a metering gap:
    // metering_gap payload.maxGapMinutes is the longest single
    // sample gap and stays null when unknown; the two numbers
    // must never be substituted for each other. Metering detail
    // fields ride in payload (beijingDay, channelRef,
    // maxGapMinutes, affectedCredentials, waivedUploadBytes,
    // waivedDownloadBytes; null = unknown, never a fabricated 0).
    durationMs: Math.max(0, endMs - Date.parse(row.first_fired_at)),
    durationBasis: row.resolved_at
      ? "first_fired_to_resolved" : "since_first_fired",
    payload,
  };
}

async function listAlerts(db, url, nowMs) {
  const allowed = new Set(["state", "kind", "subject", "limit"]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) return bareError(400, "invalid_query");
  }
  const state = url.searchParams.get("state") ?? "open";
  const kind = url.searchParams.get("kind");
  const subject = url.searchParams.get("subject");
  const limitRaw = url.searchParams.get("limit") ?? "50";
  if (!["open", "firing", "acked", "resolved", "all"].includes(state)
      || (kind !== null && !isOpsAlertKind(kind))
      || (subject !== null
        && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(subject))
      || !/^[1-9]\d{0,2}$/.test(limitRaw)
      || Number(limitRaw) > 200) {
    return bareError(400, "invalid_query");
  }
  const where = [];
  const binds = [];
  if (state === "open") where.push("state IN ('firing', 'acked')");
  else if (state !== "all") { where.push("state = ?"); binds.push(state); }
  if (kind) { where.push("kind = ?"); binds.push(kind); }
  if (subject) { where.push("subject_ref = ?"); binds.push(subject); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Number(limitRaw);
  // Unclosed views are a priority queue, not a timeline: filter
  // first, then P0->P3 / first-fired asc / id asc, then truncate.
  // History views (resolved/all) keep newest-first.
  const orderSql = state === "resolved" || state === "all"
    ? "first_fired_at DESC, id DESC"
    : `CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1
         WHEN 'P2' THEN 2 WHEN 'P3' THEN 3 ELSE 4 END,
       first_fired_at ASC, id ASC`;
  const countRow = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_ops_alerts ${whereSql}`,
  ).bind(...binds).first();
  const total = Number(countRow?.n ?? 0);
  const { results } = await db.prepare(
    `SELECT * FROM platform_ops_alerts
      ${whereSql}
      ORDER BY ${orderSql} LIMIT ?`,
  ).bind(...binds, limit).all();
  const alerts = (results ?? []).map((row) => alertProjection(row, nowMs));
  return jsonResponse(200, {
    schemaVersion: "admin-ops-alerts/v1",
    alerts,
    total,
    hasMore: total > alerts.length,
    limit,
  });
}

async function banner(db, now, env) {
  const nowMs = Date.parse(now);
  const { results } = await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE state IN ('firing', 'acked')
      ORDER BY CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1
        WHEN 'P2' THEN 2 WHEN 'P3' THEN 3 ELSE 4 END,
        first_fired_at ASC, id ASC`,
  ).all();
  const open = (results ?? []).map((row) => alertProjection(row, nowMs));
  const red = open.filter((a) => a.severity === "P0" || a.severity === "P1");
  const yellow = open.filter((a) => a.severity === "P2");
  const p3 = open.filter((a) => a.severity === "P3");
  const severityCounts = {
    P0: open.filter((a) => a.severity === "P0").length,
    P1: open.filter((a) => a.severity === "P1").length,
    P2: yellow.length,
    P3: p3.length,
  };
  // Rows are already priority-sorted, so the first row is the
  // highest severity present (P3 included; null when none open).
  const highestSeverity = open.length > 0 ? open[0].severity : null;
  const deliveryFailed = open.filter((a) => a.deliveryFailed);
  const health = await opsHealthProjection(db, { now, env });
  const evaluatorStale = health.evaluator.state === "stale"
    || health.evaluator.state === "error";
  const detail = [...red, ...yellow];
  return jsonResponse(200, {
    schemaVersion: "admin-ops-banner/v1",
    generatedAt: now,
    level: red.length > 0 || evaluatorStale ? "red"
      : yellow.length > 0 ? "yellow" : "none",
    redCount: red.length,
    yellowCount: yellow.length,
    p3Count: p3.length,
    severityCounts,
    highestSeverity,
    openCount: open.length,
    deliveryFailedCount: deliveryFailed.length,
    deliveryFailedLabel: deliveryFailed.length > 0
      ? "告警送达失败" : null,
    evaluator: health.evaluator,
    evaluatorStale,
    alerts: detail.slice(0, 20),
    detailTotal: detail.length,
    detailHasMore: detail.length > 20,
  });
}

// Returns a Response for ops-alert Admin paths, or null when the
// path is not ours (dispatcher continues).
export async function handleAdminOpsAlerts(request, env, options, actor) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname !== ROOT && !pathname.startsWith(`${ROOT}/`)) return null;
  try {
    let opsCapabilities;
    let nodeCapabilities;
    try {
      [opsCapabilities, nodeCapabilities] = await Promise.all([
        resolveOpsCapabilities(env.CONTROL_DB, actor.accountRef),
        resolveNodeCapabilities(env.CONTROL_DB, actor.accountRef),
      ]);
    } catch {
      return bareError(503, "ops_capability_source_unavailable");
    }
    const write = request.method !== "GET";
    const allowed = hasOpsCapability(
      opsCapabilities, write ? OPS_WRITE : OPS_READ)
      || hasNodeCapability(nodeCapabilities, write ? NODE_WRITE : NODE_READ);
    if (!allowed) {
      return bareError(403, "ops_capability_forbidden");
    }
    const now = nowIso(options);
    const nowMs = Date.parse(now);
    if (!write) {
      if (pathname === ROOT) return await listAlerts(env.CONTROL_DB, url, nowMs);
      if ([...url.searchParams.keys()].length !== 0) {
        return bareError(400, "invalid_query");
      }
      if (pathname === `${ROOT}/banner`) {
        return await banner(env.CONTROL_DB, now, env);
      }
      if (pathname === `${ROOT}/health`) {
        const health = await opsHealthProjection(
          env.CONTROL_DB, { now, env });
        // costMultiplierProjection never throws (not_collected
        // degrade), so the lights above survive a multiplier
        // source failure; generatedAt matches the health stamp.
        health.costMultiplier = await costMultiplierProjection(
          env.CONTROL_DB, health.generatedAt);
        // Same never-throws degrade contract as the multiplier.
        health.meteringReconciliation =
          await meteringReconciliationProjection(
            env.CONTROL_DB, health.generatedAt);
        // Same relay bypass for the slope-billing shadow report.
        health.slopeBilling = await slopeBillingProjection(
          env.CONTROL_DB, env, health.generatedAt);
        // Same never-throws degrade contract: 30-day daily
        // series for the curve page, nulls where no source row.
        health.opsTrends = await opsTrendsProjection(
          env.CONTROL_DB, health.generatedAt);
        return jsonResponse(200, health);
      }
      if (pathname === `${ROOT}/payment-health`) {
        // Three separate calibers, never merged: channels =
        // real orders only; probes = backend entry-creation
        // probe attempts only (no orders/revenue); callback
        // latency = real paid orders, entry->callback.
        const { paymentProbeHealth, callbackLatencyStats } =
          await import("./payment-probe.mjs");
        const { paymentCircuitHealth } =
          await import("./payment-circuit.mjs");
        return jsonResponse(200, {
          schemaVersion: "admin-payment-health/v1",
          generatedAt: now,
          channels: await paymentChannelHealth(env.CONTROL_DB, now),
          probes: await paymentProbeHealth(env.CONTROL_DB, now, {
            env,
            configured:
              env.PAYMENT_PROBE_WRITE_PRODUCTION_ENABLED === "true",
          }),
          // Fourth caliber, never merged into the three above:
          // whether the user side has actually cut the channel
          // off (circuit open) vs merely detecting a fault.
          circuits: await paymentCircuitHealth(env.CONTROL_DB),
          callbackLatency: await callbackLatencyStats(
            env.CONTROL_DB, now),
        });
      }
      return bareError(404, "not_found");
    }
    const ackMatch = new RegExp(`^${ROOT}/([^/]+)/ack$`).exec(pathname);
    if (!ackMatch || request.method !== "POST") {
      return bareError(404, "not_found");
    }
    if (!isFresh(actor, options)) {
      return bareError(403, "admin_fresh_mfa_required");
    }
    let gate;
    try {
      gate = await resolveMoneyWriteGate(env, {
        allowProduction: true,
        productionFlag: "ADMIN_WRITE_PRODUCTION_ENABLED",
      });
    } catch (error) {
      return bareError(503, error?.code ?? "business_write_not_enabled");
    }
    const db = createEpochFencedD1Global(env.CONTROL_DB, gate.epoch);
    const alertId = decodeURIComponent(ackMatch[1]);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(alertId)) {
      return bareError(400, "invalid_query");
    }
    const row = await ackOpsAlert({
      db,
      alertId,
      ackedBy: `cognito-admin:${actor?.subject ?? actor?.accountRef ?? "unknown"}`,
      now,
    });
    if (!row) return bareError(404, "alert_not_found");
    return jsonResponse(200, { alert: alertProjection(row, nowMs) });
  } catch {
    // Pre-0040 schema or source failure: fail closed, never a
    // fabricated empty/green answer.
    return bareError(503, "source_unavailable");
  }
}
