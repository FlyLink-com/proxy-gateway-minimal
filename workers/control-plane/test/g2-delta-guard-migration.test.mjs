import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createWorker, splitMigrationStatements } from "./helpers.mjs";

// G2: migration 0007 brings the E9 checkpoint table and the D-5c fail-batch
// guard. Guard-fire SQL is the adapter's verbatim form
// (c1-d1-data-delta-adapter.mjs guardFireStatement): an UPDATE that only
// matches a row while the authority guard is down; any match fires the
// BEFORE UPDATE trigger and aborts the whole batch.
const GUARD_FIRE =
  "UPDATE c1_delta_guard SET epoch_check = epoch_check " +
  "WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM platform_writer_authority " +
  "WHERE singleton = 1 AND phase = 'FROZEN' AND epoch = ?)";
const MIGRATION_0007 = fileURLToPath(
  new URL("../migrations/0007_c1_delta_progress_guard_slice.sql", import.meta.url),
);

test("0007 creates the checkpoint table, guard table and guard trigger", async (t) => {
  const { mf, db } = await createWorker({ seed: false, writerPhase: "BWH_ACTIVE" });
  t.after(() => mf.dispose());

  const { results } = await db
    .prepare(
      `SELECT type, name FROM sqlite_master
        WHERE name IN ('c1_delta_progress', 'c1_delta_guard', 'c1_delta_guard_fail')
        ORDER BY name`,
    )
    .all();
  assert.deepEqual(
    results.map((row) => `${row.type}:${row.name}`),
    ["table:c1_delta_guard", "trigger:c1_delta_guard_fail", "table:c1_delta_progress"],
  );

  // Guard seed row: exactly one row, (1, 0).
  const guard = await db.prepare("SELECT id, epoch_check FROM c1_delta_guard").all();
  assert.deepEqual(guard.results, [{ id: 1, epoch_check: 0 }]);

  // Checkpoint shape is adapter-compatible: the adapter INSERTs
  // (1, plan, 0) and UPDATEs applied_seq WHERE id = 1 AND plan_id = ?.
  await db
    .prepare("INSERT INTO c1_delta_progress (id, plan_id, applied_seq) VALUES (1, 'plan-g2-test', 0)")
    .run();
  const row = await db
    .prepare("SELECT plan_id, applied_seq FROM c1_delta_progress WHERE id = 1")
    .first();
  assert.deepEqual(row, { plan_id: "plan-g2-test", applied_seq: 0 });
  await db
    .prepare(
      "UPDATE c1_delta_progress SET applied_seq = 3 WHERE id = 1 AND plan_id = 'plan-g2-test' AND applied_seq = 0",
    )
    .run();
  assert.equal(
    (await db.prepare("SELECT applied_seq AS n FROM c1_delta_progress WHERE id = 1").first()).n,
    3,
  );

  // CHECK constraints: id must be 1, applied_seq must be >= 0.
  await assert.rejects(
    db.prepare("INSERT INTO c1_delta_progress (id, plan_id, applied_seq) VALUES (2, 'x', 0)").run(),
  );
  await assert.rejects(
    db.prepare("UPDATE c1_delta_progress SET applied_seq = -1 WHERE id = 1").run(),
  );
});

test("guard trigger aborts the whole batch while authority is down (fail-batch)", async (t) => {
  const { mf, db } = await createWorker({ seed: false, writerPhase: "BWH_ACTIVE" });
  t.after(() => mf.dispose());

  // Authority is BWH/BWH_ACTIVE/epoch 1, so guard-fire with frozenEpoch 2
  // matches the guard row and the trigger aborts the batch.
  await assert.rejects(
    db.batch([
      db.prepare(GUARD_FIRE).bind(2),
      db.prepare(
        "INSERT INTO c1_delta_progress (id, plan_id, applied_seq) VALUES (1, 'plan-g2-test', 0)",
      ),
    ]),
    /delta_target_not_frozen/,
  );

  // Rollback: the checkpoint insert did not land and the guard row is
  // untouched.
  assert.equal(
    (await db.prepare("SELECT COUNT(*) AS n FROM c1_delta_progress").first()).n,
    0,
  );
  assert.deepEqual(
    (await db.prepare("SELECT id, epoch_check FROM c1_delta_guard").all()).results,
    [{ id: 1, epoch_check: 0 }],
  );
});

test("guard-fire matches zero rows while authority is FROZEN (healthy path)", async (t) => {
  const { mf, db } = await createWorker({ seed: false, writerPhase: "FROZEN" });
  t.after(() => mf.dispose());

  const results = await db.batch([
    db.prepare(GUARD_FIRE).bind(2),
    db.prepare(
      "INSERT INTO c1_delta_progress (id, plan_id, applied_seq) VALUES (1, 'plan-g2-test', 0)",
    ),
  ]);
  // The guard-fire UPDATE matched 0 rows (trigger never fired); the
  // checkpoint row landed, which alone proves the batch was not aborted.
  assert.equal(results[0].meta.changes, 0);
  assert.equal(
    (await db.prepare("SELECT COUNT(*) AS n FROM c1_delta_progress").first()).n,
    1,
  );
});

test("re-running migration 0007 is a no-op", async (t) => {
  const { mf, db } = await createWorker({ seed: false, writerPhase: "BWH_ACTIVE" });
  t.after(() => mf.dispose());

  const sql = await readFile(MIGRATION_0007, "utf8");
  const statements = splitMigrationStatements(sql);
  assert.ok(
    statements.length === 4,
    `0007 must split into 4 statements, got ${statements.length}`,
  );
  // The file was already applied once by createWorker. Apply it twice more:
  // no error, still exactly one of each object, still exactly one guard row.
  await db.batch(statements.map((statement) => db.prepare(statement)));
  await db.batch(statements.map((statement) => db.prepare(statement)));
  const { results } = await db
    .prepare(
      `SELECT type, name FROM sqlite_master
        WHERE name IN ('c1_delta_progress', 'c1_delta_guard', 'c1_delta_guard_fail')
        ORDER BY name`,
    )
    .all();
  assert.deepEqual(
    results.map((row) => `${row.type}:${row.name}`),
    ["table:c1_delta_guard", "trigger:c1_delta_guard_fail", "table:c1_delta_progress"],
  );
  assert.deepEqual(
    (await db.prepare("SELECT id, epoch_check FROM c1_delta_guard").all()).results,
    [{ id: 1, epoch_check: 0 }],
  );
});
