// Node latency / handshake-failure signal (2026-12-31).
//
// External probe (scripts/ops-latency-probe.mjs) TCP-connects
// to the node endpoint repeatedly and writes aggregate rounds
// via ops-latency-probe-routes.mjs into
// platform_node_latency_samples (0051). Caliber: TCP handshake
// RTT + handshake failure rate, NOT ICMP packet loss.
//
// Evaluator: per expected node, over the last 15 minutes of
// samples -- P95 > 600ms or failure rate > 20% = P1/P2 per
// design thresholds below; collection stall (no sample for
// > 30 min once any sample exists) is its own kind so a dead
// probe cannot read as a healthy node. No samples at all =
// skipped, no reconcile (missing source never fabricates
// recovery). Both kinds default to silent observe
// (ops-alerts.mjs DEFAULT_OBSERVE_KINDS) for >= 7 days.

import { reconcileOpsAlerts } from "./ops-alerts.mjs";

export const DEFAULT_LATENCY_NODES = Object.freeze(["node-vultr-jp-01"]);
export const LATENCY_STALE_MS = 30 * 60_000;
export const LATENCY_WINDOW_MS = 15 * 60_000;

export function expectedLatencyNodes(env = {}) {
  const raw = env?.OPS_LATENCY_EXPECTED_NODES;
  if (raw == null || String(raw).trim() === "") {
    return [...DEFAULT_LATENCY_NODES];
  }
  const nodes = String(raw).split(",")
    .map((part) => part.trim()).filter(Boolean);
  return nodes.length ? nodes : [...DEFAULT_LATENCY_NODES];
}

export async function recordLatencySample(db, sample) {
  await db.prepare(
    `INSERT INTO platform_node_latency_samples
       (node_ref, target_host, target_port, sampled_at, attempts,
        successes, failures, latency_ms_avg, latency_ms_p50,
        latency_ms_p95, failure_rate, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_ref, sampled_at, source) DO NOTHING`,
  ).bind(
    sample.nodeRef, sample.targetHost, sample.targetPort,
    sample.sampledAt, sample.attempts, sample.successes,
    sample.failures, sample.latencyMsAvg, sample.latencyMsP50,
    sample.latencyMsP95, sample.failureRate, sample.source,
    sample.sampledAt,
  ).run();
}

// Pure verdict over one node's recent rounds (unit-tested).
// rows: newest first. Returns {severity|null, stale, stats}.
export function latencyVerdict(rows, now) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!rows?.length) return { severity: null, stale: false, stats: null };
  const latestMs = Date.parse(rows[0].sampled_at);
  const stale = atMs - latestMs > LATENCY_STALE_MS;
  const window = rows.filter(
    (row) => atMs - Date.parse(row.sampled_at) <= LATENCY_WINDOW_MS);
  if (!window.length) return { severity: null, stale, stats: null };
  const attempts = window.reduce((sum, r) => sum + r.attempts, 0);
  const failures = window.reduce((sum, r) => sum + r.failures, 0);
  const failureRate = attempts ? failures / attempts : 0;
  const p95 = Math.max(...window.map(
    (r) => r.latency_ms_p95 ?? 0));
  const stats = {
    attempts, failures, failureRate,
    latencyMsP95: p95 || null,
    rounds: window.length,
    latestSampledAt: rows[0].sampled_at,
  };
  let severity = null;
  if (failureRate > 0.20) severity = "P1";
  else if (failureRate > 0.05 || p95 > 600) severity = "P2";
  else if (p95 > 300) severity = "P3";
  return { severity, stale, stats };
}

export async function evaluateNodeLatencyAlerts({
  db, env = {}, now = new Date(), fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  let rows;
  try {
    rows = (await db.prepare(
      `SELECT * FROM platform_node_latency_samples
        WHERE sampled_at >= ?
        ORDER BY sampled_at DESC LIMIT 500`,
    ).bind(new Date(at.getTime() - 24 * 3600_000).toISOString())
      .all()).results ?? [];
  } catch {
    return { skipped: "no_latency_source" };
  }
  if (!rows.length) return { skipped: "no_latency_source" };
  const desired = [];
  for (const nodeRef of expectedLatencyNodes(env)) {
    const mine = rows.filter((row) => row.node_ref === nodeRef);
    if (!mine.length) {
      desired.push({
        alertKey: `node_latency_collection:${nodeRef}`,
        kind: "node_latency_collection",
        subjectRef: nodeRef, nodeRef, severity: "P2",
        payload: { nodeRef, reason: "never_reported" },
      });
      continue;
    }
    const verdict = latencyVerdict(mine, at);
    if (verdict.stale) {
      desired.push({
        alertKey: `node_latency_collection:${nodeRef}`,
        kind: "node_latency_collection",
        subjectRef: nodeRef, nodeRef, severity: "P2",
        payload: {
          nodeRef, reason: "stale",
          latestSampledAt: mine[0].sampled_at,
          staleThresholdMinutes: LATENCY_STALE_MS / 60_000,
        },
      });
    }
    if (verdict.severity) {
      desired.push({
        alertKey: `node_latency:${nodeRef}`,
        kind: "node_latency",
        subjectRef: nodeRef, nodeRef,
        severity: verdict.severity,
        payload: { nodeRef, ...verdict.stats },
      });
    }
  }
  const result = await reconcileOpsAlerts({
    db, env, desired,
    ownedKinds: ["node_latency", "node_latency_collection"],
    now: at, fetchFn,
  });
  return { ...result, samples: rows.length };
}
