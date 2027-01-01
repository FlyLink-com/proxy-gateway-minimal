// Latency probe write-back route (2026-12-31). Same rules as
// the certificate probe (ops-cert-probe-routes.mjs): shared
// secret fail-closed (OPS_LATENCY_PROBE_SECRET >= 32 chars,
// unset = surface does not exist), node allowlist, sampledAt
// within 15 minutes of server time (replay-resistant),
// epoch-fenced D1 writes. No public endpoint: an
// unauthenticated latency writer could fabricate or silence
// node quality alerts.

import {
  expectedLatencyNodes, recordLatencySample,
} from "./ops-latency.mjs";
import { log } from "./structured-log.mjs";

export const LATENCY_PROBE_SECRET_HEADER =
  "x-flylink-latency-probe-secret";
export const LATENCY_PROBE_PATH = "/v1/internal/ops/node-latency";
const MAX_BODY_BYTES = 16_384;
const MAX_RESULTS = 16;
const SAMPLED_AT_WINDOW_MS = 15 * 60_000;

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

async function secretMatches(presented, configured) {
  if (typeof presented !== "string" || !presented) return false;
  const digest = async (value) => new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([
    digest(presented), digest(configured)]);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

const numOrNull = (value, max) => {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : undefined;
};

// Pure body validation (unit-tested).
export function validateLatencyProbeBody(body, {
  now = new Date(), expectedNodes,
} = {}) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "invalid_body" };
  }
  const source = String(body.source ?? "external_probe")
    .replace(/[^a-z0-9_:-]/gi, "_").slice(0, 64) || "external_probe";
  if (!Array.isArray(body.results) || body.results.length === 0
      || body.results.length > MAX_RESULTS) {
    return { error: "invalid_results" };
  }
  const allowed = new Set(expectedNodes);
  const results = [];
  for (const entry of body.results) {
    if (!entry || typeof entry !== "object") {
      return { error: "invalid_result" };
    }
    const nodeRef = String(entry.nodeRef ?? "").trim();
    if (!allowed.has(nodeRef)) return { error: "node_not_allowlisted" };
    const sampledMs = Date.parse(entry.sampledAt ?? "");
    if (!Number.isFinite(sampledMs)
        || Math.abs(atMs - sampledMs) > SAMPLED_AT_WINDOW_MS) {
      return { error: "sampled_at_out_of_window" };
    }
    const attempts = Number(entry.attempts);
    const successes = Number(entry.successes);
    const failures = Number(entry.failures);
    if (![attempts, successes, failures].every(Number.isInteger)
        || attempts < 1 || attempts > 200
        || successes < 0 || failures < 0
        || successes + failures !== attempts) {
      return { error: "invalid_counts" };
    }
    const targetHost = String(entry.targetHost ?? "").trim()
      .toLowerCase();
    const targetPort = Number(entry.targetPort ?? 443);
    if (!/^[a-z0-9.-]{1,253}$/.test(targetHost)
        || !Number.isInteger(targetPort)
        || targetPort < 1 || targetPort > 65535) {
      return { error: "invalid_target" };
    }
    const latencyMsAvg = numOrNull(entry.latencyMsAvg, 60_000);
    const latencyMsP50 = numOrNull(entry.latencyMsP50, 60_000);
    const latencyMsP95 = numOrNull(entry.latencyMsP95, 60_000);
    if ([latencyMsAvg, latencyMsP50, latencyMsP95]
      .some((v) => v === undefined)) {
      return { error: "invalid_latency" };
    }
    if (successes === 0
        && (latencyMsAvg != null || latencyMsP95 != null)) {
      return { error: "invalid_latency" };
    }
    results.push({
      nodeRef, targetHost, targetPort,
      sampledAt: new Date(sampledMs).toISOString(),
      attempts, successes, failures,
      latencyMsAvg, latencyMsP50, latencyMsP95,
      failureRate: failures / attempts,
      source,
    });
  }
  return { source, results };
}

export async function handleLatencyProbeWriteBack(
  request, env, { db: injectedDb = null, now = new Date() } = {},
) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const configured = env?.OPS_LATENCY_PROBE_SECRET;
  if (typeof configured !== "string" || configured.length < 32) {
    return jsonError(503, "latency_probe_not_configured",
      "latency probe secret is not configured");
  }
  const presented = request.headers.get(LATENCY_PROBE_SECRET_HEADER);
  if (!(await secretMatches(presented, configured))) {
    return jsonError(401, "unauthorized",
      "a valid latency probe secret is required");
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return jsonError(413, "body_too_large", "body is too large");
  }
  let body;
  try { body = JSON.parse(text); } catch {
    return jsonError(400, "invalid_body", "body must be JSON");
  }
  const validated = validateLatencyProbeBody(body, {
    now, expectedNodes: expectedLatencyNodes(env),
  });
  if (validated.error) {
    return jsonError(400, validated.error,
      "latency probe body is invalid");
  }
  let db = injectedDb;
  if (!db) {
    try {
      const { resolveMoneyWriteGate } = await import(
        "./business-write-gate.mjs");
      const gate = await resolveMoneyWriteGate(env, {
        allowProduction: true,
        productionFlag: "OPS_ALERTS_WRITE_PRODUCTION_ENABLED",
      });
      const { createEpochFencedD1Global } = await import(
        "./epoch-fenced-d1.mjs");
      db = createEpochFencedD1Global(env.CONTROL_DB, gate.epoch);
    } catch {
      return jsonError(503, "latency_probe_write_unavailable",
        "latency probe write path is unavailable");
    }
  }
  const written = [];
  for (const result of validated.results) {
    await recordLatencySample(db, result);
    written.push({ nodeRef: result.nodeRef });
  }
  log("info", "latency_probe_writeback", {
    source: validated.source,
    nodes: written.map((entry) => entry.nodeRef),
  });
  return jsonResponse(200, { written });
}
