-- Ops alert system phase 1 (2026-12-29): one-time expansion of
-- platform_ops_alerts (0036 create, 0039 kind widening) so new alert
-- kinds never need another table rebuild.
--
-- Changes:
--   * kind: CHECK constraint dropped; plain TEXT validated in the
--     application layer (src/ops-alerts.mjs OPS_ALERT_KINDS). Adding
--     a kind is a code change only from here on.
--   * severity: 'P0' | 'P1' | 'P2' | 'P3' (delivery + banner tier).
--     Legacy rows backfill: collector_stall / node_degraded -> P1,
--     node_quota -> P1 at tier >= 90 else P2, anything else -> P1.
--   * state: adds 'acked' (firing -> acked -> resolved). Ack records
--     who/when and stops re-notification; it never closes the alert.
--     The dedupe unique index now covers firing AND acked, so one
--     fault still has at most one open row.
--   * subject_ref: the alerted object (node ref, payment channel,
--     evaluator key, ...). Backfilled from node_ref; node_ref stays
--     as a nullable compatibility column for node-shaped alerts and
--     pre-0040 readers. New non-node alerts leave node_ref NULL.
--   * acked_by / acked_at, delivery_attempts (send attempts for the
--     current notification round), last_evaluated_at (last tick that
--     still saw the fault; drives duration/impact reporting).
--   * platform_ops_evaluator_heartbeats: one row per evaluator key
--     (unified tick, P2 daily digest). The Admin banner derives
--     evaluator staleness from this table even when the evaluator
--     itself is dead and cannot write an alert row (self-monitoring
--     surface; see src/ops-alerts.mjs).
--
-- HARD DEPLOY ORDER (production, separately approved):
--   1. D1 bookmark (wrangler d1 time-travel info / bookmark)
--   2. apply this migration (0040)
--   3. deploy the Worker
--   4. open OPS_ALERTS_WRITE_PRODUCTION_ENABLED
-- Reversing 2/3 does not break node flips or the Admin node page
-- (code degrades to the old alert shape), but phase-1 alert
-- features stay inert and metering alerts lose severity/ack until
-- 0040 lands. The table is small (ops outbox rows only); the
-- rebuild preserves every row.
--
-- Rollback: restore the pre-apply D1 bookmark (Time Travel), or --
-- if only this table must revert -- rebuild the 0039 shape copying
-- id/alert_key/kind/node_ref/state (acked -> firing)/timestamps/
-- notify_count/resolved_at/delivery_state/payload_json back; rows
-- with kind outside the 0039 CHECK (payment_gateway etc.) and
-- node_ref NULL must be deleted or mapped first, and the heartbeat
-- table dropped. Bookmark restore is the supported path.

CREATE TABLE platform_ops_alerts_0040 (
  id TEXT PRIMARY KEY,
  alert_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  node_ref TEXT,
  subject_ref TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'P1'
    CHECK (severity IN ('P0', 'P1', 'P2', 'P3')),
  state TEXT NOT NULL DEFAULT 'firing'
    CHECK (state IN ('firing', 'acked', 'resolved')),
  first_fired_at TEXT NOT NULL,
  last_notified_at TEXT,
  last_attempt_at TEXT,
  last_evaluated_at TEXT,
  notify_count INTEGER NOT NULL DEFAULT 0 CHECK (notify_count >= 0),
  delivery_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (delivery_attempts >= 0),
  acked_by TEXT,
  acked_at TEXT,
  resolved_at TEXT,
  delivery_state TEXT NOT NULL DEFAULT 'disabled'
    CHECK (delivery_state IN
      ('disabled', 'pending', 'sent', 'failed', 'not_configured')),
  payload_json TEXT NOT NULL DEFAULT '{}'
);
INSERT INTO platform_ops_alerts_0040
  (id, alert_key, kind, node_ref, subject_ref, severity, state,
   first_fired_at, last_notified_at, last_attempt_at,
   last_evaluated_at, notify_count, delivery_attempts,
   acked_by, acked_at, resolved_at, delivery_state, payload_json)
  SELECT id, alert_key, kind, node_ref, node_ref,
         CASE
           WHEN kind = 'node_quota'
             AND COALESCE(json_extract(payload_json, '$.tierPct'), 0) < 90
             THEN 'P2'
           ELSE 'P1'
         END,
         state, first_fired_at, last_notified_at, last_attempt_at,
         NULL, notify_count, 0, NULL, NULL, resolved_at,
         delivery_state, payload_json
    FROM platform_ops_alerts;
DROP TABLE platform_ops_alerts;
ALTER TABLE platform_ops_alerts_0040 RENAME TO platform_ops_alerts;
CREATE UNIQUE INDEX platform_ops_alerts_open_key_uidx
  ON platform_ops_alerts (alert_key)
  WHERE state IN ('firing', 'acked');
CREATE INDEX platform_ops_alerts_subject_state_idx
  ON platform_ops_alerts (subject_ref, state, first_fired_at);
CREATE INDEX platform_ops_alerts_state_severity_idx
  ON platform_ops_alerts (state, severity, first_fired_at);
CREATE INDEX platform_ops_alerts_kind_state_idx
  ON platform_ops_alerts (kind, state, first_fired_at);

CREATE TABLE IF NOT EXISTS platform_ops_evaluator_heartbeats (
  evaluator_key TEXT PRIMARY KEY,
  last_evaluated_at TEXT NOT NULL,
  last_success_at TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
