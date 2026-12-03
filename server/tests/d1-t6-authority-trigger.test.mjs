// PR-7: D1-side authority transition guard — T6 return transfer.
//
// Proves, against the real migration SQL applied to an in-memory
// SQLite database (same better-sqlite3 pattern as
// c1-drain-bound-handoff-integration.test.mjs):
//   1. With 0005 + 0006 only, RECOVERY -> BWH_ACTIVE is refused by the
//      trigger (the pre-T6 shape) — so 0007 is the change that permits it.
//   2. With 0007 applied, the full walk including T6 succeeds with
//      epoch +1 per flip, and the next round's T1/T2 flips work from the
//      post-T6 BWH_ACTIVE row (the C-5 lockstep proof: leaving the D1
//      row at RECOVERY would strand those flips).
//   3. Invalid transitions are still refused after 0007.
// Migration 0005 itself is NOT edited (its body is pinned byte-equal to
// the frozen Staging v1 record by staging-authority-ddl.test.mjs);
// 0007 is the additive change, same convention as 0006.
// All fixtures are synthetic. No D1, no network, no production data.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import Database from "better-sqlite3";

const MIGRATIONS = fileURLToPath(new URL("../../workers/control-plane/migrations", import.meta.url));

function applyMigrations(db, names) {
  for (const name of names) {
    db.exec(readFileSync(join(MIGRATIONS, name), "utf8"));
  }
}

function flip(db, authority, phase, epoch) {
  db.prepare(
    "UPDATE platform_writer_authority SET authority = ?, phase = ?, epoch = ? WHERE singleton = 1",
  ).run(authority, phase, epoch);
}

function state(db) {
  const row = db.prepare("SELECT authority, phase, epoch FROM platform_writer_authority WHERE singleton = 1").get();
  return [row.authority, row.phase, row.epoch];
}

function assertTriggerRefused(db, authority, phase, epoch) {
  assert.throws(
    () => flip(db, authority, phase, epoch),
    /writer_authority_transition_denied/,
  );
}

test("PR7-T6-D1-01 with 0005+0006 only, RECOVERY -> BWH_ACTIVE is refused by the trigger", (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  applyMigrations(db, ["0005_writer_authority_guard_slice.sql", "0006_writer_authority_insert_guard_slice.sql"]);
  assert.deepEqual(state(db), ["BWH", "BWH_ACTIVE", 1]);
  flip(db, "BWH", "FROZEN", 2);
  flip(db, "D1", "D1_ACTIVE", 3);
  flip(db, "D1", "RECOVERY", 4);
  assert.deepEqual(state(db), ["D1", "RECOVERY", 4]);
  assertTriggerRefused(db, "BWH", "BWH_ACTIVE", 5);
  assert.deepEqual(state(db), ["D1", "RECOVERY", 4]);
});

test("PR7-T6-D1-02 with 0007, the T6 flip succeeds and the next round's T1/T2 flips work from it", (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  applyMigrations(db, [
    "0005_writer_authority_guard_slice.sql",
    "0006_writer_authority_insert_guard_slice.sql",
    "0007_t6_return_transfer_guard_slice.sql",
  ]);
  assert.deepEqual(state(db), ["BWH", "BWH_ACTIVE", 1]);
  // First round to RECOVERY.
  flip(db, "BWH", "FROZEN", 2);
  flip(db, "D1", "D1_ACTIVE", 3);
  flip(db, "D1", "RECOVERY", 4);
  // T6: the D1 row flips to BWH/BWH_ACTIVE/epoch+1 (C-5, decided).
  flip(db, "BWH", "BWH_ACTIVE", 5);
  assert.deepEqual(state(db), ["BWH", "BWH_ACTIVE", 5]);
  // New round from the post-T6 row: T1 then T2 advance in lockstep.
  flip(db, "BWH", "FROZEN", 6);
  assert.deepEqual(state(db), ["BWH", "FROZEN", 6]);
  flip(db, "D1", "D1_ACTIVE", 7);
  assert.deepEqual(state(db), ["D1", "D1_ACTIVE", 7]);
  // And a second T6 after a second T3 works the same way.
  flip(db, "D1", "RECOVERY", 8);
  flip(db, "BWH", "BWH_ACTIVE", 9);
  assert.deepEqual(state(db), ["BWH", "BWH_ACTIVE", 9]);
});

test("PR7-T6-D1-03 with 0007, invalid transitions and epoch jumps are still refused", (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  applyMigrations(db, [
    "0005_writer_authority_guard_slice.sql",
    "0006_writer_authority_insert_guard_slice.sql",
    "0007_t6_return_transfer_guard_slice.sql",
  ]);
  // Skips and wrong directions.
  assertTriggerRefused(db, "D1", "D1_ACTIVE", 2);
  assertTriggerRefused(db, "D1", "RECOVERY", 2);
  assertTriggerRefused(db, "BWH", "BWH_ACTIVE", 1);
  flip(db, "BWH", "FROZEN", 2);
  assertTriggerRefused(db, "D1", "RECOVERY", 3);
  assertTriggerRefused(db, "BWH", "BWH_ACTIVE", 4);
  // Epoch must advance by exactly one: a jump is refused even on the
  // T6 edge itself.
  flip(db, "D1", "D1_ACTIVE", 3);
  flip(db, "D1", "RECOVERY", 4);
  assertTriggerRefused(db, "BWH", "BWH_ACTIVE", 6);
  assertTriggerRefused(db, "BWH", "BWH_ACTIVE", 4);
  assert.deepEqual(state(db), ["D1", "RECOVERY", 4]);
  // The legal T6 flip still works afterwards.
  flip(db, "BWH", "BWH_ACTIVE", 5);
  assert.deepEqual(state(db), ["BWH", "BWH_ACTIVE", 5]);
});
