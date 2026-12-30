-- Node rate policy follow-up fixes (2026-12-30, architecture plan
-- review of #1207, B-phase gate). 0041 is history once applied and
-- is NOT edited here; this migration only adds the atomic-save
-- head version and removes 0041's redundant indexes.
--
-- Atomic whole-order save: one head row per node carries the
-- policy version. Admin PUT states baseVersion and the batch sets
-- version = baseVersion + 1 unconditionally; the trigger aborts
-- the statement (and with it the whole D1 batch, including row
-- upserts and the success audit) unless that is exactly
-- OLD.version + 1. Concurrent first-create collides on the head
-- primary key and likewise aborts. A stale writer therefore gets
-- 409 with zero partial rows and zero success audits.
--
-- Rollback: drop trigger + head table; indexes are cosmetic.

CREATE TABLE IF NOT EXISTS platform_node_rate_policy_head (
  node_ref TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_by TEXT,
  updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS platform_node_rate_policy_head_step BEFORE UPDATE OF version ON platform_node_rate_policy_head WHEN NEW.version != OLD.version + 1 BEGIN SELECT RAISE(ABORT, 'rate_policy_conflict'); END;

-- 0041 created a plain index on the same three columns as the
-- UNIQUE constraint; drop the duplicate. The alert evaluator
-- filters revision > 0 first, so index that leading column
-- instead of (state, updated_at).
DROP INDEX IF EXISTS platform_node_rate_policy_node_idx;
DROP INDEX IF EXISTS platform_node_rate_policy_state_idx;
CREATE INDEX IF NOT EXISTS platform_node_rate_policy_revision_idx
  ON platform_node_rate_policy (revision, state);
