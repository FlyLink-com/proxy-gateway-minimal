-- Dynamic cost multiplier (2026-12-31, Yi ruling): internal cost
-- accounting only, user quota deduction is untouched. The daily
-- reconciliation row gains the three multiplier values (observed
-- fact / constant target anchor 1.20 / feedback control), the
-- cumulative gap D the integral term amortizes back to zero, the
-- day's gap delta, and the green/yellow/red/frozen status.
-- Deploy order: bookmark -> apply 0045 -> deploy Worker. Code
-- degrades pre-0045 (multiplier columns absent -> reconciliation
-- persists as before, Admin reports not_collected).
-- Rollback: bookmark restore; the added columns may also simply
-- stay (nullable, no ledger semantics).

ALTER TABLE platform_metering_daily_reconciliation
  ADD COLUMN cost_multiplier_observed REAL;
ALTER TABLE platform_metering_daily_reconciliation
  ADD COLUMN cost_multiplier_target REAL;
ALTER TABLE platform_metering_daily_reconciliation
  ADD COLUMN cost_multiplier_control REAL;
ALTER TABLE platform_metering_daily_reconciliation
  ADD COLUMN cumulative_gap_bytes INTEGER;
ALTER TABLE platform_metering_daily_reconciliation
  ADD COLUMN gap_delta_bytes INTEGER;
ALTER TABLE platform_metering_daily_reconciliation
  ADD COLUMN multiplier_status TEXT
  CHECK (multiplier_status IS NULL OR multiplier_status IN
    ('green', 'yellow', 'red', 'frozen'));
