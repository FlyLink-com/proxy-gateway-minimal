#!/usr/bin/env node
// External node latency probe (2026-12-31).
//
// TCP-connects to the node endpoint N times (default 20),
// computes handshake RTT avg/P50/P95 and handshake failure
// rate (NOT ICMP packet loss), writes one aggregate round
// back through POST /v1/internal/ops/node-latency.
// Cadence suggestion: every 5 minutes from a host outside
// the node itself (probe host/endpoint/secret are deploy-time
// decisions, same batch as the certificate probe).
//
// Usage (secret via environment only, never argv/logs):
//   OPS_LATENCY_PROBE_SECRET=<redacted>
//   OPS_LATENCY_PROBE_ENDPOINT=https://<control-plane>/v1/internal/ops/node-latency
//   node scripts/ops-latency-probe.mjs [--dry-run]
// Env overrides: OPS_LATENCY_NODE_REF (node-vultr-jp-01),
// OPS_LATENCY_TARGET_HOST (jp2.gccwebos.com),
// OPS_LATENCY_TARGET_PORT (443), OPS_LATENCY_ATTEMPTS (20).
import net from "node:net";

const nodeRef = process.env.OPS_LATENCY_NODE_REF
  || "node-vultr-jp-01";
const targetHost = process.env.OPS_LATENCY_TARGET_HOST
  || "jp2.gccwebos.com";
const targetPort = Number(process.env.OPS_LATENCY_TARGET_PORT || 443);
const attempts = Math.min(200, Math.max(1,
  Number(process.env.OPS_LATENCY_ATTEMPTS || 20)));
const TIMEOUT_MS = 5_000;

function connectOnce() {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const socket = net.connect({ host: targetHost, port: targetPort });
    const done = (ok) => {
      socket.destroy();
      resolve(ok
        ? Number(process.hrtime.bigint() - started) / 1e6 : null);
    };
    socket.setTimeout(TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const percentile = (sorted, q) => sorted.length
  ? sorted[Math.min(sorted.length - 1,
    Math.floor(q * sorted.length))] : null;

const latencies = [];
let failures = 0;
for (let i = 0; i < attempts; i += 1) {
  const ms = await connectOnce();
  if (ms == null) failures += 1;
  else latencies.push(ms);
}
latencies.sort((a, b) => a - b);
const payload = {
  source: "external_probe",
  results: [{
    nodeRef, targetHost, targetPort,
    sampledAt: new Date().toISOString(),
    attempts,
    successes: latencies.length,
    failures,
    latencyMsAvg: latencies.length
      ? latencies.reduce((s, v) => s + v, 0) / latencies.length
      : null,
    latencyMsP50: percentile(latencies, 0.5),
    latencyMsP95: percentile(latencies, 0.95),
  }],
};

if (process.argv.includes("--dry-run")) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  const endpoint = process.env.OPS_LATENCY_PROBE_ENDPOINT;
  const secret = process.env.OPS_LATENCY_PROBE_SECRET;
  if (!endpoint || !secret) {
    console.error("OPS_LATENCY_PROBE_ENDPOINT and "
      + "OPS_LATENCY_PROBE_SECRET are required (or --dry-run)");
    process.exit(2);
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-flylink-latency-probe-secret": secret,
    },
    body: JSON.stringify(payload),
  });
  console.log(`write-back HTTP ${response.status}`);
  if (!response.ok) process.exit(1);
}
