-- Metering alert fix (2026-12-31, two P2 false-alarm shapes):
--
--   1. Gap waived bytes were never written (waived_*_bytes all
--      NULL), so a waived window could only be guessed at after
--      the fact. The write path now records an estimate plus how
--      it was derived: waived_estimate_status is
--      exact | estimated | unknown | not_applicable (unknown =
--      explicitly not estimable, bytes stay NULL, never a
--      fabricated number; not_applicable = cursor_initialized,
--      a new credential has no waived window) and
--      waived_estimate_method names the derivation
--      (counter_difference | pre_reset_rate_x_window |
--      counter_lower_bound | discarded_delta).
--   2. A node's first / half-covered day judged the cost
--      multiplier red on partial data (Japan 2026-12-28, ratio
--      1.329 on a half day, back to ~1.24 on full days).
--      multiplier_status gains the neutral 'insufficient_sample'
--      state (coverage below the full-day thresholds in
--      metering-health.mjs freezes judgement instead of
--      green/yellow/red), and the day's NIC coverage
--      (sample rows + span minutes) is persisted so the freeze
--      reason is auditable from the row itself.
--
-- Assumes 0043 + 0045 already applied (production state);
-- 0047 (slope billing shadow) is independent of these tables.
-- Deploy order: bookmark -> apply 0048 -> deploy Worker. Code
-- degrades pre-0048: gap writes fall back to the pre-0048 shape
-- (waived bytes still land, status/method do not), and an
-- insufficient-sample day persists as 'frozen' until the new
-- CHECK exists, so a reversed order cannot break metering or
-- the evaluator.
-- Rollback: bookmark restore; the added gap columns may also
-- simply stay (nullable, no ledger semantics). The rebuilt
-- reconciliation table only widens a CHECK and adds nullable
-- coverage columns.

ALTER TABLE platform_metering_gap_events
  ADD COLUMN waived_estimate_status TEXT
  CHECK (waived_estimate_status IS NULL
    OR waived_estimate_status IN
      ('exact', 'estimated', 'unknown', 'not_applicable'));
ALTER TABLE platform_metering_gap_events
  ADD COLUMN waived_estimate_method TEXT
  CHECK (waived_estimate_method IS NULL
    OR waived_estimate_method IN
      ('counter_difference', 'pre_reset_rate_x_window',
       'counter_lower_bound', 'discarded_delta'));

CREATE TABLE platform_metering_daily_reconciliation_0048 (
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
  cost_multiplier_observed REAL,
  cost_multiplier_target REAL,
  cost_multiplier_control REAL,
  cumulative_gap_bytes INTEGER,
  gap_delta_bytes INTEGER,
  multiplier_status TEXT
    CHECK (multiplier_status IS NULL OR multiplier_status IN
      ('green', 'yellow', 'red', 'frozen', 'insufficient_sample')),
  coverage_nic_sample_rows INTEGER
    CHECK (coverage_nic_sample_rows IS NULL
      OR coverage_nic_sample_rows >= 0),
  coverage_span_minutes INTEGER
    CHECK (coverage_span_minutes IS NULL
      OR coverage_span_minutes >= 0),
  PRIMARY KEY (beijing_day, node_ref)
);
INSERT INTO platform_metering_daily_reconciliation_0048
  (beijing_day, node_ref, user_upload_bytes, user_download_bytes,
   user_sample_rows, nic_rx_bytes, nic_tx_bytes, protocol_json,
   user_to_nic_ratio, verdict, created_at, updated_at,
   cost_multiplier_observed, cost_multiplier_target,
   cost_multiplier_control, cumulative_gap_bytes, gap_delta_bytes,
   multiplier_status)
SELECT beijing_day, node_ref, user_upload_bytes,
  user_download_bytes, user_sample_rows, nic_rx_bytes,
  nic_tx_bytes, protocol_json, user_to_nic_ratio, verdict,
  created_at, updated_at, cost_multiplier_observed,
  cost_multiplier_target, cost_multiplier_control,
  cumulative_gap_bytes, gap_delta_bytes, multiplier_status
FROM platform_metering_daily_reconciliation;
DROP TABLE platform_metering_daily_reconciliation;
ALTER TABLE platform_metering_daily_reconciliation_0048
  RENAME TO platform_metering_daily_reconciliation;
