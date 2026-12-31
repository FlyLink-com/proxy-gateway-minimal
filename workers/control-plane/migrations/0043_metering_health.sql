-- Metering health (2026-12-30, Yi: 流量统计是否正常应当进日志、
-- 避免计量宕机). Three additions, no user-ledger semantics change:
--   1. gap events: baseline / counter reset / cursor init leave a
--      trace (when, which channel, how long the window was, waived
--      bytes unknown = NULL, never estimated into the ledger);
--   2. daily reconciliation: user ledger vs NIC ledger per Beijing
--      day per node, so ratio drift is visible after the fact;
--   3. sample-freshness / gap / reconciliation alerts reuse
--      platform_ops_alerts (kind is free text since 0040).
-- Deploy order: bookmark -> apply 0043 -> deploy Worker. Code
-- degrades gracefully pre-0043 (gap writes best-effort, evaluator
-- skips), so a reversed order cannot break metering writes.
-- Rollback: bookmark restore, or drop the two new tables (alert
-- rows of the new kinds may stay; they resolve on their own).

CREATE TABLE IF NOT EXISTS platform_metering_gap_events (
  id TEXT PRIMARY KEY,
  source_ref TEXT NOT NULL,
  channel_ref TEXT NOT NULL,
  credential_digest TEXT,
  event_kind TEXT NOT NULL CHECK (event_kind IN (
    'baseline_recorded', 'baseline_discarded',
    'counter_reset_detected', 'cursor_initialized')),
  gap_started_at TEXT,
  gap_ended_at TEXT NOT NULL,
  gap_minutes INTEGER CHECK (gap_minutes IS NULL OR gap_minutes >= 0),
  waived_upload_bytes INTEGER
    CHECK (waived_upload_bytes IS NULL OR waived_upload_bytes >= 0),
  waived_download_bytes INTEGER
    CHECK (waived_download_bytes IS NULL OR waived_download_bytes >= 0),
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_metering_gap_events_channel_idx
  ON platform_metering_gap_events (channel_ref, created_at);

CREATE TABLE IF NOT EXISTS platform_metering_daily_reconciliation (
  beijing_day TEXT NOT NULL,
  node_ref TEXT NOT NULL,
  user_upload_bytes INTEGER NOT NULL DEFAULT 0,
  user_download_bytes INTEGER NOT NULL DEFAULT 0,
  user_sample_rows INTEGER NOT NULL DEFAULT 0,
  nic_rx_bytes INTEGER NOT NULL DEFAULT 0,
  nic_tx_bytes INTEGER NOT NULL DEFAULT 0,
  protocol_json TEXT NOT NULL DEFAULT '{}',
  user_to_nic_ratio REAL,
  verdict TEXT NOT NULL DEFAULT 'ok'
    CHECK (verdict IN ('ok', 'anomaly', 'insufficient_data')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (beijing_day, node_ref)
);
