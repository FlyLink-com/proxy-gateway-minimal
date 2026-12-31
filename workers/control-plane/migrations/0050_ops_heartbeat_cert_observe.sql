-- Ops heartbeat observability + certificate collection
-- (2026-12-31, alert A batch: subscription heartbeat zero-row
-- investigation, certificate collector write-back, silent
-- observe mode).
--
-- Background: 0046 built both signal tables, but production
-- stayed at zero rows and the failure was indistinguishable --
-- the heartbeat writer swallowed every error into `false`, the
-- caller never recorded the return value, and the certificate
-- table had no collector at all (external probe results were
-- never written back). This migration adds the evidence columns
-- and counters that make each failure mode visible:
--
--   1. platform_subscription_render_heartbeats gains
--      last_attempt_at / last_failure_at / last_failure_class
--      (error category only -- never a token, subscription link
--      or raw error text). Attempt/success/failure COUNTS live
--      in the minute-bucket table below so the single heartbeat
--      row stays SQL-throttled to one stamp a minute.
--   2. platform_subscription_render_minutes: per-minute outcome
--      buckets (rendered / business_reject / system_failure /
--      heartbeat_write_failure) split by interface kind
--      (full / profile / provider). This is the reserved input
--      for the 15-minute subscription success rate
--      (rendered / (rendered + system_failure)); the light is
--      NOT driven by the rate yet -- that is the next batch.
--      No user, tenant, token or artifact identifier is stored.
--   3. platform_certificate_expiry is rebuilt so a domain whose
--      probe has only ever failed still has a row (not_after
--      nullable), with source / last_attempt_at /
--      consecutive_failures / last_error_class. Coverage and
--      staleness are derived against the expected-domain list
--      (src/ops-health-signals.mjs, env-overridable); a missing
--      or stale domain can no longer read green.
--
-- Silent observe mode needs no schema: observed alerts are
-- recorded with payload.observe=true and delivery_state
-- 'disabled' (see src/ops-alerts.mjs resolveObserveKinds).
--
-- Deploy order: D1 bookmark -> apply 0050 -> deploy Worker ->
-- confirm observe kinds (default: certificate_expiry +
-- certificate_collection) -> only after >= 7 days observation
-- and Yi's nod, set OPS_ALERT_OBSERVE_KINDS=none to go live.
-- Code degrades pre-0050 (counters/buckets fail-open with a
-- classified log line, certificate health keeps the 0046
-- unknown), so a reversed order breaks neither rendering nor
-- the lights. Rollback: bookmark restore; or drop the minute
-- table and rebuild certificate_expiry to the 0046 shape
-- (rows with not_after NULL must be dropped first). All three
-- tables hold ops signals only, no ledger semantics.

ALTER TABLE platform_subscription_render_heartbeats
  ADD COLUMN last_attempt_at TEXT;
ALTER TABLE platform_subscription_render_heartbeats
  ADD COLUMN last_failure_at TEXT;
ALTER TABLE platform_subscription_render_heartbeats
  ADD COLUMN last_failure_class TEXT;

CREATE TABLE IF NOT EXISTS platform_subscription_render_minutes (
  minute_bucket TEXT NOT NULL,
  kind TEXT NOT NULL
    CHECK (kind IN ('full', 'profile', 'provider')),
  outcome TEXT NOT NULL
    CHECK (outcome IN ('rendered', 'business_reject',
      'system_failure', 'heartbeat_write_failure')),
  n INTEGER NOT NULL DEFAULT 0 CHECK (n >= 0),
  PRIMARY KEY (minute_bucket, kind, outcome)
);
CREATE INDEX IF NOT EXISTS idx_subscription_render_minutes_bucket
  ON platform_subscription_render_minutes (minute_bucket);

CREATE TABLE platform_certificate_expiry_0050 (
  domain TEXT PRIMARY KEY,
  not_after TEXT,
  checked_at TEXT,
  source TEXT,
  last_attempt_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
    CHECK (consecutive_failures >= 0),
  last_error_class TEXT
);
INSERT INTO platform_certificate_expiry_0050
  (domain, not_after, checked_at)
  SELECT domain, not_after, checked_at
    FROM platform_certificate_expiry;
DROP TABLE platform_certificate_expiry;
ALTER TABLE platform_certificate_expiry_0050
  RENAME TO platform_certificate_expiry;
