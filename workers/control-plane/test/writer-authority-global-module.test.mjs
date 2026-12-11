import assert from "node:assert/strict";
import test from "node:test";
import { createWorker } from "./helpers.mjs";
import {
  WriterAuthorityGlobalRepository,
  WriterAuthorityGlobalError,
  classifyAuthorityGlobalBatchFailure,
  resolveServerGlobalEpoch,
  MAX_WRITER_GLOBAL_EPOCH,
} from "../src/writer-authority-global.mjs";
import { WriterAuthorityRepository } from "../src/writer-authority.mjs";

// Worker fencing batch 2: the global-domain reader module
// (src/writer-authority-global.mjs) over the 0020 tables. It mirrors
// writer-authority.mjs structurally but reads ONLY the global tables; the
// Agent domain (epoch 3) is never touched. The global table starts EMPTY
// (takeover seed is batch 3/5 work), so every read path must fail closed
// on an empty table -- never a default epoch, never a guess.

const TAKEOVER_SEED_SQL =
  "INSERT INTO platform_writer_authority_global " +
  "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
  "VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-12T00:00:00.000Z', 'synth-takeover-freeze-20')";

// Walk the legal trigger transitions from the FROZEN/20 seed to the
// requested global state. Mirrors the takeover path (FROZEN/20 ->
// D1_ACTIVE/21 -> RECOVERY/22) and the freeze rollback (FROZEN -> BWH_ACTIVE).
async function seedGlobal(db, state) {
  await db.prepare(TAKEOVER_SEED_SQL).run();
  if (state === "FROZEN") return;
  if (state === "BWH_ACTIVE") {
    await db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'BWH_ACTIVE', " +
      "epoch = 21, changed_at = '2026-12-12T00:00:01.000Z' WHERE singleton = 1",
    ).run();
    return;
  }
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase = 'D1_ACTIVE', authority = 'D1', " +
    "epoch = 21, changed_at = '2026-12-12T00:00:01.000Z' WHERE singleton = 1",
  ).run();
  if (state === "D1_ACTIVE") return;
  if (state === "RECOVERY") {
    await db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'RECOVERY', " +
      "epoch = 22, changed_at = '2026-12-12T00:00:02.000Z' WHERE singleton = 1",
    ).run();
    return;
  }
  throw new Error("unknown synthetic global state: " + state);
}

async function globalGateEpoch(db) {
  return (await db
    .prepare("SELECT accepted_epoch FROM platform_writer_gate_global")
    .first()).accepted_epoch;
}

test("global module: empty table fails closed on every read path, no default epoch", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new WriterAuthorityGlobalRepository(db);

  // No row at all: the takeover has not happened yet.
  await assert.rejects(repo.currentGlobal(), (err) =>
    err instanceof WriterAuthorityGlobalError &&
    err.code === "writer_authority_global_unavailable");
  await assert.rejects(repo.currentWritableGlobalEpoch(), (err) =>
    err.code === "writer_authority_global_unavailable");
  await assert.rejects(repo.assertWritableGlobal(21), (err) =>
    err.code === "writer_authority_global_unavailable");
  await assert.rejects(resolveServerGlobalEpoch(db), (err) =>
    err.code === "writer_authority_global_unavailable");

  // The gate statement itself is only a statement builder, but executing
  // it against the empty table is denied atomically by the trigger.
  await assert.rejects(
    db.batch([repo.gateStatementGlobal(21)]),
    /writer_authority_global_denied/,
  );
  assert.equal(await globalGateEpoch(db), 0);

  // The Agent domain is unaffected by the empty global table.
  assert.deepEqual(await new WriterAuthorityRepository(db).current(), {
    authority: "D1", phase: "D1_ACTIVE", epoch: 3,
  });
});

test("global module: non-D1_ACTIVE states reject writes but currentGlobal still reads", async (t) => {
  const cases = [
    ["FROZEN", "BWH", 20],
    ["BWH_ACTIVE", "BWH", 21],
    ["RECOVERY", "D1", 22],
  ];
  for (const [phase, authority, epoch] of cases) {
    const { mf, db } = await createWorker({ seed: false });
    t.after(() => mf.dispose());
    await seedGlobal(db, phase);
    const repo = new WriterAuthorityGlobalRepository(db);

    // Reading the row itself succeeds: the row exists and is well-formed.
    assert.deepEqual(await repo.currentGlobal(), { authority, phase, epoch });
    // But it is not writable: only D1/D1_ACTIVE yields an epoch.
    await assert.rejects(repo.currentWritableGlobalEpoch(), (err) =>
      err.code === "writer_authority_global_not_d1");
    await assert.rejects(repo.assertWritableGlobal(epoch), (err) =>
      err.code === "writer_authority_global_not_d1");
    await assert.rejects(resolveServerGlobalEpoch(db), (err) =>
      err.code === "writer_authority_global_not_d1");
    // The gate trigger agrees: nothing is accepted while not D1_ACTIVE.
    await assert.rejects(
      db.batch([repo.gateStatementGlobal(epoch)]),
      /writer_authority_global_denied/,
    );
    assert.equal(await globalGateEpoch(db), 0);
  }
});

test("global module: D1_ACTIVE reads the row value and rejects a stale epoch", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedGlobal(db, "D1_ACTIVE");
  const repo = new WriterAuthorityGlobalRepository(db);

  assert.deepEqual(await repo.currentGlobal(), {
    authority: "D1", phase: "D1_ACTIVE", epoch: 21,
  });
  assert.equal(await repo.currentWritableGlobalEpoch(), 21);
  assert.equal(await resolveServerGlobalEpoch(db), 21);
  assert.deepEqual(await repo.assertWritableGlobal(21), {
    authority: "D1", phase: "D1_ACTIVE", epoch: 21,
  });

  // Stale epoch (the pre-takeover freeze epoch) is refused, not accepted.
  await assert.rejects(repo.assertWritableGlobal(20), (err) =>
    err.code === "writer_epoch_global_stale");
  await assert.rejects(repo.assertWritableGlobal(22), (err) =>
    err.code === "writer_epoch_global_stale");
  // Malformed epoch arguments are refused before any read.
  for (const bad of [0, -1, 1.5, "21", null, MAX_WRITER_GLOBAL_EPOCH + 1]) {
    await assert.rejects(repo.assertWritableGlobal(bad), (err) =>
      err.code === "writer_epoch_global_required");
  }
});

test("global module: gate statement pins the gate to the current epoch in the same batch", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedGlobal(db, "D1_ACTIVE");
  const repo = new WriterAuthorityGlobalRepository(db);

  // Current epoch admitted through the batch-gate shape (INSERT ... ON
  // CONFLICT upsert, as the fenced business batch uses it).
  await db.batch([repo.gateStatementGlobal(21)]);
  assert.equal(await globalGateEpoch(db), 21);

  // Stale epoch denied atomically; the gate keeps the pinned value.
  await assert.rejects(
    db.batch([repo.gateStatementGlobal(20)]),
    /writer_authority_global_denied/,
  );
  assert.equal(await globalGateEpoch(db), 21);

  // The gate statement builder itself rejects malformed epochs.
  for (const bad of [0, "21", MAX_WRITER_GLOBAL_EPOCH + 1]) {
    assert.throws(() => repo.gateStatementGlobal(bad), (err) =>
      err instanceof WriterAuthorityGlobalError &&
      err.code === "writer_epoch_global_required");
  }
});

test("global module: missing global schema fails closed as unavailable", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await db.prepare("DROP TABLE platform_writer_authority_global").run();
  const repo = new WriterAuthorityGlobalRepository(db);

  await assert.rejects(repo.currentGlobal(), (err) =>
    err.code === "writer_authority_global_unavailable");
  await assert.rejects(repo.currentWritableGlobalEpoch(), (err) =>
    err.code === "writer_authority_global_unavailable");
  await assert.rejects(resolveServerGlobalEpoch(db), (err) =>
    err.code === "writer_authority_global_unavailable");
});

test("global module: batch-failure classifier maps trigger denials, nothing else", async (t) => {
  assert.deepEqual(
    classifyAuthorityGlobalBatchFailure(
      new Error("D1_ERROR: writer_authority_global_denied")),
    new WriterAuthorityGlobalError("writer_epoch_global_stale"),
  );
  assert.deepEqual(
    classifyAuthorityGlobalBatchFailure(
      new Error("D1_ERROR: writer_authority_global_transition_denied")),
    new WriterAuthorityGlobalError("writer_epoch_global_stale"),
  );
  assert.deepEqual(
    classifyAuthorityGlobalBatchFailure(
      new Error("D1_ERROR: no such table: platform_writer_authority_global")),
    new WriterAuthorityGlobalError("writer_authority_global_unavailable"),
  );
  // Agent-domain denials must NOT be claimed by the global classifier.
  assert.equal(
    classifyAuthorityGlobalBatchFailure(new Error("writer_authority_denied")),
    null,
  );
  assert.equal(
    classifyAuthorityGlobalBatchFailure(new Error("boom")),
    null,
  );
  assert.equal(classifyAuthorityGlobalBatchFailure(null), null);
});

test("global module: repository requires a D1Database binding", async (t) => {
  assert.throws(() => new WriterAuthorityGlobalRepository(null), TypeError);
  assert.throws(() => new WriterAuthorityGlobalRepository({}), TypeError);
  await assert.rejects(resolveServerGlobalEpoch(null), (err) =>
    err.code === "writer_authority_global_unavailable");
});
