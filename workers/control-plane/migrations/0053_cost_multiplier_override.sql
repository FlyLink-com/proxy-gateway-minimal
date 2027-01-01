-- Cost multiplier operator override (2027-01-01, Yi approved
-- the project in the main session): a manual unfreeze port for
-- the metering-health evaluator.
--
-- Why: multiplier_status is not stored state an operator can
-- flip -- the evaluator recomputes it deterministically from
-- raw data (samples / NIC / gap events) every tick. On
-- 2027-01-01 a hand edit of the reconciliation row
-- (frozen -> yellow) was overwritten back to frozen by the next
-- tick, because the 2026-12-31 gap events (26 rows) still feed
-- the same verdict. A durable manual unfreeze therefore has to
-- be an input the evaluator itself honours on every recompute,
-- with an operator, a reason and an expiry -- hence tables,
-- not a config flag or an env var.
--
-- Semantics (design: operator-override-design.md):
--   * target_status is 'yellow' ONLY (DB CHECK enforces it):
--     an override asserts "this freeze is dirty data", never
--     "the observation is fine". Yellow semantics (Yi ruling
--     2027-01-01) keep the base layer at the 1.20 anchor billing
--     in full and let the correction layer only converge toward
--     the anchor, so even a misused override on a truly red day
--     cannot wash the day green or expand the correction.
--   * Duration is capped at 72h twice: API validation and the
--     expires_at CHECK below. Expiry is derived from the clock,
--     never a stored status: revoked_at set -> revoked;
--     now >= expires_at -> expired; otherwise active.
--   * The evaluator exempts only the EXTERNAL freeze input
--     (gap day / non-ok reconciliation verdict) while an
--     override is active and caps a red result at yellow. The
--     control law's internal sanity guards (minimum volume,
--     observed sanity band) and insufficient_sample are NOT
--     exempted; costMultiplierStep itself is unchanged.
--   * platform_metering_daily_reconciliation gains a nullable
--     cost_multiplier_override_id: the evaluator writes it only
--     on days whose freeze input the override actually exempted,
--     so every override-touched day traces back to who approved
--     it and why.
--   * Events are append-only audit: created / revoked are
--     written by the write routes in the same batch as the
--     override row change; expired is backfilled once by the
--     evaluator (NOT EXISTS guard, tick-reentrant).
--
-- Deploy order: D1 Time Travel bookmark -> apply 0053 ->
-- deploy Worker -> deploy relay whitelist -> deploy Admin.
-- Code degrades pre-0053: the evaluator probe finds no override
-- tables and behaves exactly as before; the write routes fail
-- closed 503; the projection reports override: null.
-- Rollback: bookmark restore; the added tables/column may also
-- simply stay (inert without the code honouring them).

CREATE TABLE platform_cost_multiplier_overrides (
  id TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  target_status TEXT NOT NULL CHECK (target_status = 'yellow'),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  effective_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT,
  revoke_reason TEXT,
  CHECK (expires_at > effective_at),
  -- Numeric duration backstop (the API enforces integer hours
  -- 1..72 exactly): julianday parses the ISO-Z timestamps,
  -- unlike a string compare against datetime() output, whose
  -- space separator would misjudge an exactly-72h expiry. The
  -- 0.0001h (0.36s) slack only absorbs float rounding in the
  -- julianday difference; a real overage is seconds or more.
  CHECK ((julianday(expires_at) - julianday(effective_at)) * 24
         <= 72.0001)
);
CREATE INDEX idx_cost_multiplier_overrides_node
  ON platform_cost_multiplier_overrides (node_ref, expires_at);

CREATE TABLE platform_cost_multiplier_override_events (
  id TEXT PRIMARY KEY,
  override_id TEXT NOT NULL,
  node_ref TEXT NOT NULL,
  event_kind TEXT NOT NULL
    CHECK (event_kind IN ('created', 'revoked', 'expired')),
  actor TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_cost_multiplier_override_events_node
  ON platform_cost_multiplier_override_events (node_ref, created_at);
CREATE INDEX idx_cost_multiplier_override_events_override
  ON platform_cost_multiplier_override_events (override_id, created_at);

ALTER TABLE platform_metering_daily_reconciliation
  ADD COLUMN cost_multiplier_override_id TEXT;
