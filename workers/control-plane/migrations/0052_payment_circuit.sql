-- Payment channel circuit breaker (batch 0, 2027-01-01):
-- user-side automatic fail-closed per payment channel.
--
-- Numbering: 0051 is taken by the latency/loss probe Draft
-- (#1247, unmerged); this batch takes 0052 so the two lines
-- can merge in either order without a filename collision.
--
-- Why: detection already exists on two independent signals --
-- the backend entry-creation probe (payment_probe, 0049) and
-- real-order failures (payment_gateway) -- but nothing acted
-- on the user side: with a channel broken at the provider,
-- users kept creating orders and hitting the failure. The
-- circuit breaker closes that loop: when a channel is judged
-- down, the recharge catalog stops offering it and order
-- creation refuses it, until the probe proves recovery.
--
-- Agreed rules (Yi, 2027-01-01, evidence in
-- dashboard-gap-remediation batch0 research):
--   * OPEN when the probe verdict is firing (2 consecutive
--     distinct planned slots failed) OR a payment_gateway
--     alert for the channel is open (either signal alone).
--   * CLOSE only on 2 consecutive NEW valid probe 'ok'
--     samples collected after the circuit opened. Real-order
--     successes never close a circuit: once the circuit is
--     open, new orders stop, so the real-order signal goes
--     silent and could never prove recovery anyway.
--   * Probe evidence stale / missing NEVER opens a circuit
--     (fail-open: no evidence is not a measured failure, and
--     a stale-triggered circuit could never close because its
--     only closing source is the same broken probe chain).
--   * Probe cadence stays 30 min; thresholds mirror the
--     existing alert thresholds, no new debounce numbers.
--
-- Tables:
--   * platform_payment_circuit_state: one row per channel,
--     the current state the user-side read paths consult
--     (catalog projection + order creation + Admin health).
--     Transitions are CAS updates on this row so concurrent
--     ticks cannot double-apply a transition.
--   * platform_payment_circuit_events: append-only history,
--     one row per open/close transition -- the full audit
--     trail Yi required (when, which signal, when released).
--
-- Deploy order (production, separately approved): D1
-- bookmark -> apply 0052 -> deploy Worker. Code degrades
-- pre-0052: state reads fail open (no circuit enforced) and
-- the maintenance tick records a storage error without
-- touching alerts, so a reversed order breaks neither
-- recharge nor the existing alert lines.
-- Rollback: revert the Worker (reads fail open again) or
-- bookmark restore; dropping these tables removes all
-- enforcement and must not be read as channel recovery.
-- The payment_circuit alert kind starts in silent observe
-- (see ops-alerts DEFAULT_OBSERVE_KINDS): the breaker action
-- itself is live from deploy, only its Telegram delivery
-- observes >= 7 days before going live.

CREATE TABLE IF NOT EXISTS platform_payment_circuit_state (
  channel TEXT PRIMARY KEY CHECK (channel IN ('wechat_pay', 'alipay')),
  state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  opened_at TEXT,
  opened_source_kind TEXT CHECK (opened_source_kind IS NULL
    OR opened_source_kind IN ('payment_probe', 'payment_gateway')),
  closed_at TEXT,
  close_source TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_payment_circuit_events (
  event_ref TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('wechat_pay', 'alipay')),
  action TEXT NOT NULL CHECK (action IN ('opened', 'closed')),
  source_kind TEXT,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_payment_circuit_events_channel_idx
  ON platform_payment_circuit_events (channel, created_at DESC);
