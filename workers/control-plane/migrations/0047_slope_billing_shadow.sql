-- Slope billing ledger (2026-12-31, Yi: "开始走斜率入账吧").
--
-- The dynamic cost multiplier's control value (m_ctl, anchor 1.20)
-- starts being applied to user traffic through this ledger ONLY.
-- platform_usage_samples / platform_usage_rollups stay RAW bytes
-- forever: they are the measured fact the observed multiplier
-- (exit / user ledger) and the daily reconciliation divide by, so
-- inflating them would corrupt m_obs and double-count the gap D.
-- Instead every metered sample may gain one ledger row here:
--   kind='shadow'   would-be billed bytes, user deduction untouched
--                   (shadow-first comparison phase);
--   kind='enforce'  billed bytes actually counted against quota
--                   (gray allowlist only, mode default off);
--   kind='reversal' signed correction of an enforce row (rollback
--                   冲正); rows are never deleted or rewritten.
-- Quota/display add SUM(extra_bytes) of enforce+reversal rows for
-- the entitlement's current cycle on top of the raw cycle usage.
-- Rollback: SLOPE_BILLING_MODE=off returns new samples to 1.0
-- immediately; already-enforced extra stays counted for its cycle
-- (不追溯) unless reversal rows are written to cancel it.
-- Deploy order: bookmark -> apply 0047 -> deploy Worker. Code
-- degrades pre-0047 (table absent -> no ledger rows, quota reads
-- raw only, Admin reports not_collected).
-- Retention: shadow rows prune with usage samples (45d default);
-- enforce/reversal rows are billing facts and never prune.

CREATE TABLE IF NOT EXISTS platform_slope_billing_ledger (
  id TEXT PRIMARY KEY,
  sample_id TEXT,
  account_id TEXT NOT NULL,
  entitlement_id TEXT NOT NULL,
  channel_ref TEXT,
  node_ref TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('shadow', 'enforce', 'reversal')),
  raw_upload_bytes INTEGER NOT NULL DEFAULT 0,
  raw_download_bytes INTEGER NOT NULL DEFAULT 0,
  raw_total_bytes INTEGER NOT NULL DEFAULT 0,
  multiplier REAL NOT NULL,
  multiplier_source TEXT NOT NULL
    CHECK (multiplier_source IN ('control', 'anchor_fallback')),
  billed_total_bytes INTEGER NOT NULL DEFAULT 0,
  extra_bytes INTEGER NOT NULL DEFAULT 0,
  cycle_started_at TEXT,
  observed_at TEXT NOT NULL,
  reversal_of TEXT,
  reason TEXT,
  created_at TEXT NOT NULL
);

-- One ledger row per metered sample: metering replays are
-- idempotent by sample digest, and the ledger inherits that.
CREATE UNIQUE INDEX IF NOT EXISTS idx_slope_billing_sample
  ON platform_slope_billing_ledger(sample_id)
  WHERE sample_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_slope_billing_entitlement_cycle
  ON platform_slope_billing_ledger(entitlement_id, kind, cycle_started_at);

CREATE INDEX IF NOT EXISTS idx_slope_billing_observed
  ON platform_slope_billing_ledger(kind, observed_at);
