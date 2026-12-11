-- Worker fencing global authority domain (fencing design 2026-12-11, §3.1
-- scheme A). Parallel to the Agent domain in 0005/0006: its own singleton
-- table, gate, and trigger set, so the global epoch (BWH 19) and the Agent
-- epoch (3) never share a row, a gate, or a counter again.
-- Existing platform_writer_authority / platform_writer_gate are untouched:
-- they stay the Agent domain (epoch 3, Agent receipt protocol unaffected).
-- This batch only creates the tables and guards. It writes NO authority
-- seed row: the takeover seed (FROZEN/20 with receiptRef, then
-- FROZEN -> D1_ACTIVE/21) is batch 3/5 work, under its own receipt.
-- The gate row below is NOT an authority seed: like 0005 it pre-seeds the
-- fail-closed initial state (accepted_epoch 0 = nothing accepted yet).
--
-- SEED EXCEPTION, FIXED BY THIS MIGRATION (reviewers: hold this line):
-- the insert guard below admits exactly one INSERT, and only while the
-- table is still empty, and only with a non-empty receipt_ref (the
-- takeover receipt). Every later INSERT -- with or without a receipt,
-- including INSERT OR REPLACE / UPSERT replays -- is refused. The
-- exception is exactly-once and is NOT reusable: there is no second
-- seed, no re-seed, and no "seed again after delete" path (delete is
-- refused outright). Any future re-seed needs a new migration + review.
CREATE TABLE platform_writer_authority_global (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  authority TEXT NOT NULL CHECK(authority IN ('BWH', 'D1')),
  phase TEXT NOT NULL CHECK(phase IN ('BWH_ACTIVE', 'FROZEN', 'D1_ACTIVE', 'RECOVERY')),
  epoch INTEGER NOT NULL CHECK(epoch BETWEEN 1 AND 2147483647),
  changed_at TEXT NOT NULL,
  receipt_ref TEXT NOT NULL DEFAULT '',
  CHECK (
    (authority = 'BWH' AND phase IN ('BWH_ACTIVE', 'FROZEN')) OR
    (authority = 'D1' AND phase IN ('D1_ACTIVE', 'RECOVERY'))
  )
);
-- No authority seed row in this batch (see header). The first row arrives
-- with the takeover receipt in batch 3/5.

-- Fail closed if a privileged operator tries to skip the freeze or re-use
-- an epoch. RECOVERY -> BWH_ACTIVE is NOT implemented: reverse reconciliation
-- must be proven before a later schema/contract explicitly authorizes it.
-- Trigger text mirrors 0005 verbatim, table/trigger/error names suffixed
-- _global; the five allowed transitions are unchanged.
CREATE TRIGGER platform_writer_authority_global_transition_guard
BEFORE UPDATE ON platform_writer_authority_global
BEGIN
  SELECT CASE WHEN (
    NEW.singleton <> 1 OR NEW.epoch <> OLD.epoch + 1 OR
    NOT (
      (OLD.phase = 'BWH_ACTIVE' AND NEW.phase = 'FROZEN' AND NEW.authority = 'BWH') OR
      (OLD.phase = 'FROZEN' AND NEW.phase = 'BWH_ACTIVE' AND NEW.authority = 'BWH') OR
      (OLD.phase = 'FROZEN' AND NEW.phase = 'D1_ACTIVE' AND NEW.authority = 'D1') OR
      (OLD.phase = 'D1_ACTIVE' AND NEW.phase = 'RECOVERY' AND NEW.authority = 'D1') OR
      (OLD.phase = 'RECOVERY' AND NEW.phase = 'D1_ACTIVE' AND NEW.authority = 'D1')
    )
  ) THEN RAISE(ABORT, 'writer_authority_global_transition_denied') END; END;

CREATE TRIGGER platform_writer_authority_global_delete_guard
BEFORE DELETE ON platform_writer_authority_global
BEGIN SELECT RAISE(ABORT, 'writer_authority_global_delete_denied'); END;

-- Exactly-once seed exception (see header): the only INSERT this guard
-- ever admits is the first row, while the table is still empty, carrying
-- a non-empty receipt_ref. Mirrors the 0006 "no INSERT after seed" rule,
-- with the single seed itself defined here instead of in a prior file.
CREATE TRIGGER platform_writer_authority_global_insert_guard
BEFORE INSERT ON platform_writer_authority_global
BEGIN
  SELECT CASE WHEN NOT (
    (SELECT COUNT(*) FROM platform_writer_authority_global) = 0 AND
    NEW.singleton = 1 AND NEW.receipt_ref <> ''
  ) THEN RAISE(ABORT, 'writer_authority_global_insert_denied') END; END;

-- The one-row gate is an atomic precondition to the business INSERTs in
-- D1Database.batch(). It is NOT an independent business writer or a journal.
CREATE TABLE platform_writer_gate_global (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  accepted_epoch INTEGER NOT NULL CHECK(accepted_epoch BETWEEN 0 AND 2147483647)
);
INSERT INTO platform_writer_gate_global (singleton, accepted_epoch) VALUES (1, 0);

-- Both INSERT and UPSERT UPDATE paths enforce the *current* global
-- authority in the same database transaction as the protected business
-- writes. accepted_epoch is pinned to the global authority row's epoch.
CREATE TRIGGER platform_writer_gate_global_insert_guard
BEFORE INSERT ON platform_writer_gate_global
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM platform_writer_authority_global
      WHERE singleton = 1 AND authority = 'D1'
        AND phase = 'D1_ACTIVE' AND epoch = NEW.accepted_epoch
  ) THEN RAISE(ABORT, 'writer_authority_global_denied') END; END;

CREATE TRIGGER platform_writer_gate_global_update_guard
BEFORE UPDATE ON platform_writer_gate_global
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM platform_writer_authority_global
      WHERE singleton = 1 AND authority = 'D1'
        AND phase = 'D1_ACTIVE' AND epoch = NEW.accepted_epoch
  ) THEN RAISE(ABORT, 'writer_authority_global_denied') END; END;
