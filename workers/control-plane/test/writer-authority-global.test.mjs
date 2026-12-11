import assert from "node:assert/strict";
import test from "node:test";
import { createWorker } from "./helpers.mjs";

// Worker fencing batch 1: migration 0020 creates the global authority
// domain (platform_writer_authority_global + platform_writer_gate_global)
// parallel to the Agent domain in 0005/0006. The Agent row/gate are
// untouched; the global authority table starts EMPTY -- the takeover seed
// (FROZEN/20 with receiptRef) is batch 3/5 work, not this batch.

const SEED_SQL =
  "INSERT INTO platform_writer_authority_global " +
  "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
  "VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-12T00:00:00.000Z', 'synth-takeover-freeze-20')";

async function globalRow(db) {
  return db
    .prepare(
      "SELECT singleton, authority, phase, epoch, changed_at, receipt_ref " +
      "FROM platform_writer_authority_global WHERE singleton = 1",
    )
    .first();
}

async function globalCount(db) {
  return (await db
    .prepare("SELECT COUNT(*) AS n FROM platform_writer_authority_global")
    .first()).n;
}

test("0020: global authority starts empty and the Agent domain is untouched", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());

  assert.equal(await globalCount(db), 0);
  assert.equal(await globalRow(db), null);
  // Gate pre-seeds the fail-closed initial state (accepted_epoch 0), like
  // 0005. It is not an authority seed.
  assert.deepEqual(
    await db
      .prepare("SELECT singleton, accepted_epoch FROM platform_writer_gate_global")
      .first(),
    { singleton: 1, accepted_epoch: 0 },
  );
  // Agent domain: same values as before 0020.
  assert.deepEqual(
    await db
      .prepare("SELECT authority, phase, epoch FROM platform_writer_authority WHERE singleton = 1")
      .first(),
    { authority: "D1", phase: "D1_ACTIVE", epoch: 3 },
  );
  assert.equal(
    (await db.prepare("SELECT accepted_epoch FROM platform_writer_gate").first())
      .accepted_epoch,
    0,
  );
});

test("0020: seed exception admits exactly one receipted insert, then refuses all", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());

  // No receipt (receipt_ref defaults to ''): refused while the table is empty.
  await assert.rejects(
    db.prepare(
      "INSERT INTO platform_writer_authority_global " +
      "(singleton, authority, phase, epoch, changed_at) " +
      "VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-12T00:00:00.000Z')",
    ).run(),
    /writer_authority_global_insert_denied/,
  );
  assert.equal(await globalCount(db), 0);

  // First row with a receipt: admitted (this is the takeover seed shape;
  // the value here is synthetic and the real seed is batch 3/5 work).
  await db.prepare(SEED_SQL).run();
  assert.deepEqual(await globalRow(db), {
    singleton: 1,
    authority: "BWH",
    phase: "FROZEN",
    epoch: 20,
    changed_at: "2026-12-12T00:00:00.000Z",
    receipt_ref: "synth-takeover-freeze-20",
  });

  // Second INSERT, even with a receipt: refused. The exception is not reusable.
  await assert.rejects(
    db.prepare(
      "INSERT INTO platform_writer_authority_global " +
      "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
      "VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-12T00:00:01.000Z', 'synth-second-seed')",
    ).run(),
    /writer_authority_global_insert_denied/,
  );
  assert.equal(await globalCount(db), 1);

  // INSERT OR REPLACE must not smuggle a second seed past the guard.
  await db.prepare("PRAGMA recursive_triggers = OFF").run();
  await assert.rejects(
    db.prepare(
      "INSERT OR REPLACE INTO platform_writer_authority_global " +
      "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
      "VALUES (1, 'D1', 'D1_ACTIVE', 21, '2026-12-12T00:00:02.000Z', 'synth-replace-seed')",
    ).run(),
    /writer_authority_global_(insert|delete)_denied/,
  );
  assert.deepEqual(await globalRow(db), {
    singleton: 1,
    authority: "BWH",
    phase: "FROZEN",
    epoch: 20,
    changed_at: "2026-12-12T00:00:00.000Z",
    receipt_ref: "synth-takeover-freeze-20",
  });
});

test("0020: transition guard allows only the five legal +1 transitions", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await db.prepare(SEED_SQL).run();

  // Skipped epoch: refused.
  await assert.rejects(
    db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'D1_ACTIVE', authority = 'D1', " +
      "epoch = 22 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );
  // Same epoch, no +1: refused.
  await assert.rejects(
    db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'D1_ACTIVE', authority = 'D1', " +
      "epoch = 20 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );
  // FROZEN -> RECOVERY is not a legal transition: refused.
  await assert.rejects(
    db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'RECOVERY', authority = 'D1', " +
      "epoch = 21 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );

  // The takeover path: FROZEN/20 -> D1_ACTIVE/21, then D1_ACTIVE/21 -> RECOVERY/22.
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase = 'D1_ACTIVE', authority = 'D1', " +
    "epoch = 21, changed_at = '2026-12-12T00:00:01.000Z' WHERE singleton = 1",
  ).run();
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase = 'RECOVERY', " +
    "epoch = 22, changed_at = '2026-12-12T00:00:02.000Z' WHERE singleton = 1",
  ).run();

  // RECOVERY -> BWH_ACTIVE stays closed (reverse reconciliation unproven).
  await assert.rejects(
    db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'BWH_ACTIVE', authority = 'BWH', " +
      "epoch = 23 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );
  assert.equal((await globalRow(db)).phase, "RECOVERY");

  // RECOVERY -> D1_ACTIVE resumes.
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase = 'D1_ACTIVE', " +
    "epoch = 23, changed_at = '2026-12-12T00:00:03.000Z' WHERE singleton = 1",
  ).run();
  assert.deepEqual(
    await db
      .prepare("SELECT authority, phase, epoch FROM platform_writer_authority_global WHERE singleton = 1")
      .first(),
    { authority: "D1", phase: "D1_ACTIVE", epoch: 23 },
  );
});

test("0020: global gate is pinned to the global authority epoch", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());

  const gateEpoch = async () =>
    (await db.prepare("SELECT accepted_epoch FROM platform_writer_gate_global").first())
      .accepted_epoch;

  // No authority row yet: the gate accepts nothing.
  await assert.rejects(
    db.prepare("UPDATE platform_writer_gate_global SET accepted_epoch = 21 WHERE singleton = 1").run(),
    /writer_authority_global_denied/,
  );
  assert.equal(await gateEpoch(), 0);

  await db.prepare(SEED_SQL).run();
  // FROZEN is not writable: still nothing accepted.
  await assert.rejects(
    db.prepare("UPDATE platform_writer_gate_global SET accepted_epoch = 20 WHERE singleton = 1").run(),
    /writer_authority_global_denied/,
  );
  assert.equal(await gateEpoch(), 0);

  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase = 'D1_ACTIVE', authority = 'D1', " +
    "epoch = 21, changed_at = '2026-12-12T00:00:01.000Z' WHERE singleton = 1",
  ).run();
  // Stale epoch refused; current epoch admitted, via both UPDATE and the
  // UPSERT shape the fenced batch gate uses.
  await assert.rejects(
    db.prepare("UPDATE platform_writer_gate_global SET accepted_epoch = 20 WHERE singleton = 1").run(),
    /writer_authority_global_denied/,
  );
  await db.prepare(
    "INSERT INTO platform_writer_gate_global (singleton, accepted_epoch) VALUES (1, 21) " +
    "ON CONFLICT(singleton) DO UPDATE SET accepted_epoch = excluded.accepted_epoch",
  ).run();
  assert.equal(await gateEpoch(), 21);
  await assert.rejects(
    db.prepare(
      "INSERT INTO platform_writer_gate_global (singleton, accepted_epoch) VALUES (1, 20) " +
      "ON CONFLICT(singleton) DO UPDATE SET accepted_epoch = excluded.accepted_epoch",
    ).run(),
    /writer_authority_global_denied/,
  );
  assert.equal(await gateEpoch(), 21);
});

test("0020: global authority row cannot be deleted", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await db.prepare(SEED_SQL).run();
  await assert.rejects(
    db.prepare("DELETE FROM platform_writer_authority_global WHERE singleton = 1").run(),
    /writer_authority_global_delete_denied/,
  );
  assert.equal(await globalCount(db), 1);
});
