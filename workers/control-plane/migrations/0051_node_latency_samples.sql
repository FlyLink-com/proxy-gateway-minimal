-- Node latency / handshake-failure samples (2026-12-31, Yi
-- approved latency-loss collector). External probe
-- (scripts/ops-latency-probe.mjs) TCP-connects to the node
-- endpoint N times per round and writes one aggregate row per
-- node per round through the authenticated internal route
-- POST /v1/internal/ops/node-latency (secret fail-closed,
-- node allowlist, 15-min replay window -- same rules as the
-- certificate probe, 0050).
--
-- Caliber, stated plainly: latency_* is TCP handshake RTT and
-- failure_rate is handshake failure rate. This is NOT ICMP
-- packet loss; the curve field packet_loss_rate carries this
-- failure rate and must be labeled as such wherever shown.
-- No row = not collected (null on the curve), never 0.
--
-- Deploy order: D1 bookmark -> apply 0051 -> deploy Worker ->
-- configure OPS_LATENCY_PROBE_SECRET + probe host/cadence ->
-- observe >= 7 days (node_latency kinds default to silent
-- observe) -> Yi decides going live. Rollback: drop table.

CREATE TABLE IF NOT EXISTS platform_node_latency_samples (
  node_ref TEXT NOT NULL,
  target_host TEXT NOT NULL,
  target_port INTEGER NOT NULL CHECK (target_port BETWEEN 1 AND 65535),
  sampled_at TEXT NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 200),
  successes INTEGER NOT NULL CHECK (successes >= 0),
  failures INTEGER NOT NULL CHECK (failures >= 0),
  latency_ms_avg REAL CHECK (latency_ms_avg IS NULL OR latency_ms_avg >= 0),
  latency_ms_p50 REAL CHECK (latency_ms_p50 IS NULL OR latency_ms_p50 >= 0),
  latency_ms_p95 REAL CHECK (latency_ms_p95 IS NULL OR latency_ms_p95 >= 0),
  failure_rate REAL NOT NULL CHECK (failure_rate BETWEEN 0 AND 1),
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (successes + failures = attempts),
  PRIMARY KEY (node_ref, sampled_at, source)
);
CREATE INDEX IF NOT EXISTS idx_node_latency_samples_sampled
  ON platform_node_latency_samples (sampled_at);
