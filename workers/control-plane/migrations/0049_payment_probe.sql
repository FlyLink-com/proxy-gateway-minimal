-- Payment probe (2026-12-31, renumbered 0047 -> 0049 on
-- 2026-12-31: master 0047 is slope billing, #1237 takes 0048):
-- backend scheduled XSD entry-creation probe for WeChat /
-- Alipay, replacing the browser recharge inspection (portal
-- login + manual QR generation) as the active "can users still
-- get a payment entry" signal.
--
-- Isolation contract (the reason this is its own table):
--   * Probe attempts NEVER write platform_payment_orders. They
--     carry no account, no offer, no Coins expectation, so they
--     cannot enter the recharge ledger, revenue, referral
--     accrual, Ads Purchase, or the real-order payment_gateway
--     alert statistics. Real-order health and probe health are
--     reported side by side, never merged.
--   * The probe only asks XSD to create an entry (unifiedorder)
--     at the minimum denomination and discards the returned
--     code_url: it is never stored, logged, or shown. Nobody
--     pays it; the unpaid provider order expires on XSD's side.
--     If a callback ever named a probe ref, the crediting path
--     has no order row to credit and fails closed.
--   * diag_shape reuses the sanitized xsdEntryFailureShape
--     ('diag-*') so probe failures read like real-order failures
--     in logs/alerts without carrying the entry URL or secrets.
--
-- Concurrency / freshness contract (review remediation):
--   * slot_key is the planned slot (channel + interval bucket).
--     The UNIQUE index below is the atomic claim: a tick INSERTs
--     a 'claimed' row BEFORE calling XSD; only the claim winner
--     calls the provider, duplicates skip. One planned slot can
--     therefore never count as two consecutive failures.
--   * outcome: claimed (in flight; stale claimed = result
--     unknown) / ok / fail (valid samples) / unknown (provider
--     called but the result could not be recorded; counts as
--     neither success nor a failure round) / skipped (planned
--     slot not attempted, skip_reason says why, e.g.
--     xsd_not_configured). planned_at / attempted_at /
--     completed_at keep plan, attempt and successful collection
--     distinct for freshness checks: no sample for 48h is stale,
--     never ok, and only a new valid 'ok' resolves an alert.
--   * notify_claim on platform_ops_alerts is the atomic
--     notification claim: only the UPDATE winner sends, so two
--     concurrent reconciles cannot double-send (incl. P0).
--     Code degrades pre-0049 to a last_attempt_at CAS.
--
-- Retention: rows older than 30 days are pruned by the probe
-- tick itself, except the newest ok / newest fail per channel
-- (pruning must never manufacture a recovery). The table holds
-- ops evidence only, no ledger semantics.
--
-- Deploy order (production, separately approved, AFTER #1237):
-- D1 bookmark -> apply 0049 -> deploy Worker -> open
-- PAYMENT_PROBE_WRITE_PRODUCTION_ENABLED. Code degrades pre-0049
-- (probe tick fail-closed on missing table, payment-health probe
-- block reports not_collected), so a reversed order breaks
-- neither recharge nor the health lights.
-- Rollback: close the switch first, then bookmark restore or
-- drop this table. Closing the switch / dropping the table does
-- NOT resolve open payment_probe alerts and must not be read as
-- recovery: open rows stay open (stale/unknown in health) until
-- a new valid probe success resolves them, or an operator
-- resolves them explicitly in the alert center as a manual
-- close (not a recovery notice).

CREATE TABLE IF NOT EXISTS platform_payment_probes (
  probe_ref TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('wechat_pay', 'alipay')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  outcome TEXT NOT NULL CHECK (outcome IN
    ('claimed', 'ok', 'fail', 'unknown', 'skipped')),
  diag_shape TEXT,
  latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  slot_key TEXT,
  planned_at TEXT,
  attempted_at TEXT,
  completed_at TEXT,
  skip_reason TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS platform_payment_probes_slot_idx
  ON platform_payment_probes (channel, slot_key)
  WHERE slot_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS platform_payment_probes_channel_created_idx
  ON platform_payment_probes (channel, created_at DESC);

ALTER TABLE platform_ops_alerts ADD COLUMN notify_claim TEXT;
