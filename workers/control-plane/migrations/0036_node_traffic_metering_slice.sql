-- Node-level traffic metering skeleton, phase 1 (2026-12-28).
--
-- This is a SECOND ledger, separate from per-user quota metering
-- (platform_usage_samples/rollups/cursors, migration 0009/0013):
-- it measures node -> provider traffic (NIC rx/tx cumulative
-- counters), collector heartbeats, per-node provider quota config
-- and an ops alert outbox. Node totals must never be written into
-- the user tables: those rows are bound to account/entitlement and
-- a synthetic binding would pollute quota, ledger and supply
-- cut-off accounting.
--
-- Migration number: 0035 is occupied by the in-flight notification
-- PR #1187, so this slice takes 0036. If #1187 lands first the
-- numbers stay as-is; if this lands first, #1187 keeps 0035 only if
-- it merges before this file is applied anywhere -- otherwise the
-- later PR renumbers to max+1 at merge time. Applying this
-- migration alone enables nothing: the write route additionally
-- requires NODE_METERING_WRITE_PRODUCTION_ENABLED=true (default
-- off) and alert delivery defaults to no channel (OPS_ALERT_CHANNEL
-- unset = alerts land in the outbox only, nothing is sent).
--
-- No quota rows are seeded here: quota bytes / cycle anchor /
-- counting_mode must be verified against the provider panel first
-- (see ops/node-metering/seed-node-traffic-quotas.sql.example,
-- enabled=0 until verified). A node with no quota row still gets
-- counters/heartbeats recorded and shows in the Admin data layer
-- with quota=null; stall alerts use quota rows with enabled=1 OR
-- any node that has ever heartbeated (see evaluator).

-- Per-node provider quota configuration. counting_mode records how
-- the provider counts bytes against the quota; it is configuration,
-- not an assumption: 'tx' | 'rx' | 'rx_tx' | 'max_rx_tx'. Proxy
-- traffic crosses the NIC twice (rx ~= tx ~= user bytes), so
-- rx_tx burns roughly 2x the user-metered volume.
CREATE TABLE IF NOT EXISTS platform_node_traffic_quotas (
  node_ref TEXT PRIMARY KEY,
  provider_ref TEXT,
  quota_bytes INTEGER NOT NULL DEFAULT 0 CHECK (quota_bytes >= 0),
  counting_mode TEXT NOT NULL DEFAULT 'tx'
    CHECK (counting_mode IN ('tx', 'rx', 'rx_tx', 'max_rx_tx')),
  cycle_anchor_at TEXT,
  cycle_months INTEGER NOT NULL DEFAULT 1
    CHECK (cycle_months >= 1 AND cycle_months <= 24),
  interface_name TEXT,
  warn_pct_1 INTEGER NOT NULL DEFAULT 80
    CHECK (warn_pct_1 >= 1 AND warn_pct_1 <= 100),
  warn_pct_2 INTEGER NOT NULL DEFAULT 90
    CHECK (warn_pct_2 >= 1 AND warn_pct_2 <= 100),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  -- Stall-alert expectation switch, independent of quota enabled:
  -- 1 = this node is expected to heartbeat (stall alerts fire even
  -- while quota alerts are disabled); 0 = retired/decommissioned,
  -- evaluator stays silent and resolves存量 stall alerts. A node
  -- with NO quota row that has heartbeated is still evaluated;
  -- silencing such a node = insert a row with stall_enabled=0.
  stall_enabled INTEGER NOT NULL DEFAULT 1 CHECK (stall_enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  updated_by TEXT
);

-- Cumulative counter cursors, mirroring platform_usage_counter_
-- cursors semantics: first sight initializes (no sample), stale
-- observations are ignored, a decrease or boot_id change is a reset
-- (epoch+1, no sample, gap traffic is dropped, never backfilled).
CREATE TABLE IF NOT EXISTS platform_node_traffic_cursors (
  node_ref TEXT NOT NULL,
  counter_kind TEXT NOT NULL
    CHECK (counter_kind IN ('nic', 'protocol', 'chain')),
  counter_key TEXT NOT NULL,
  rx_bytes INTEGER NOT NULL CHECK (rx_bytes >= 0),
  tx_bytes INTEGER NOT NULL CHECK (tx_bytes >= 0),
  boot_id TEXT,
  epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  observed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (node_ref, counter_kind, counter_key)
);

-- Minute-level delta samples derived from cursor diffs.
-- sample_digest is the idempotency key (hash of node/kind/key/
-- epoch/cumulative values): replaying the same cumulative report
-- never double-counts. Retention is 13 months by default (provider
-- reconciliation lookback), pruned by the scheduled tick with its
-- own parameter -- never mixed with the 90-day user-sample prune.
CREATE TABLE IF NOT EXISTS platform_node_traffic_samples (
  id TEXT PRIMARY KEY,
  sample_digest TEXT NOT NULL UNIQUE,
  node_ref TEXT NOT NULL,
  counter_kind TEXT NOT NULL
    CHECK (counter_kind IN ('nic', 'protocol', 'chain')),
  counter_key TEXT NOT NULL,
  channel_ref TEXT,
  peer_node_ref TEXT,
  traffic_class TEXT NOT NULL DEFAULT 'nic'
    CHECK (traffic_class IN ('nic', 'protocol', 'chain_in', 'chain_out')),
  interval_started_at TEXT NOT NULL,
  interval_ended_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  rx_delta_bytes INTEGER NOT NULL CHECK (rx_delta_bytes >= 0),
  tx_delta_bytes INTEGER NOT NULL CHECK (tx_delta_bytes >= 0),
  source_ref TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_node_traffic_samples_node_idx
  ON platform_node_traffic_samples (node_ref, counter_kind, observed_at);

-- Collector heartbeats: the agent reports every minute whether or
-- not there was traffic, so "no traffic" and "collector dead" are
-- distinguishable (the 2026-12-23 BWH stall went unnoticed for
-- ~5 days precisely because zero observations said nothing).
-- collector_key examples: 'user:hy2', 'user:tuic', 'user:vless',
-- 'nic'. last_success_at only advances on ok=1 reports.
CREATE TABLE IF NOT EXISTS platform_node_collector_heartbeats (
  node_ref TEXT NOT NULL,
  collector_key TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_success_at TEXT,
  last_error_code TEXT,
  agent_version TEXT,
  boot_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (node_ref, collector_key)
);

-- Ops alert outbox. alert_key dedupes one event:
--   stall:<node>:<collector>          (re-notify at most every 6h)
--   quota:<node>:<cycle_start>:<pct>  (once per tier per cycle)
--   quota:<node>:<cycle_start>:100    (over quota)
-- At most one firing row per alert_key (partial unique index);
-- recovery flips the row to resolved and a later recurrence opens
-- a new row. delivery_state: 'disabled' (no channel configured,
-- the default), 'pending', 'sent', 'failed', 'not_configured'.
CREATE TABLE IF NOT EXISTS platform_ops_alerts (
  id TEXT PRIMARY KEY,
  alert_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('collector_stall', 'node_quota')),
  node_ref TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'firing'
    CHECK (state IN ('firing', 'resolved')),
  first_fired_at TEXT NOT NULL,
  last_notified_at TEXT,
  last_attempt_at TEXT,
  notify_count INTEGER NOT NULL DEFAULT 0 CHECK (notify_count >= 0),
  resolved_at TEXT,
  delivery_state TEXT NOT NULL DEFAULT 'disabled'
    CHECK (delivery_state IN
      ('disabled', 'pending', 'sent', 'failed', 'not_configured')),
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS platform_ops_alerts_firing_key_uidx
  ON platform_ops_alerts (alert_key) WHERE state = 'firing';
CREATE INDEX IF NOT EXISTS platform_ops_alerts_node_state_idx
  ON platform_ops_alerts (node_ref, state, first_fired_at);
