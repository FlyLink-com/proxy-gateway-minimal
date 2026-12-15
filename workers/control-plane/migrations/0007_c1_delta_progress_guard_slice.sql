-- G2 (Yi 2026-12-06: Worker migration, NOT initCheckpoint): DDL for the E9
-- final-delta checkpoint table and the D-5c fail-batch guard.
-- c1_delta_progress structure is plan D-4 verbatim (and the local adapter
-- test fixture form); c1_delta_guard + c1_delta_guard_fail are plan §7.3
-- verbatim in meaning. The trigger is written on one line so the test
-- harness statement splitter (helpers.mjs, splits on `;` + newline, as in
-- 0005) keeps it whole; semantics identical to the plan draft.
-- Idempotent: IF NOT EXISTS / OR IGNORE make re-running this file a no-op;
-- wrangler additionally tracks applied migrations in d1_migrations and
-- never re-executes a file.
-- V-03 note: neither table is in the 30-table MAPPING; declare them in
-- drill/acceptance reports (1 row + 1 trigger), do not count as drift.
CREATE TABLE IF NOT EXISTS c1_delta_progress (
  id INTEGER PRIMARY KEY CHECK(id=1),
  plan_id TEXT NOT NULL,
  applied_seq INTEGER NOT NULL CHECK(applied_seq>=0)
);
CREATE TABLE IF NOT EXISTS c1_delta_guard (
  id INTEGER PRIMARY KEY CHECK(id=1),
  epoch_check INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO c1_delta_guard (id, epoch_check) VALUES (1, 0);
CREATE TRIGGER IF NOT EXISTS c1_delta_guard_fail BEFORE UPDATE ON c1_delta_guard BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;
