// Worker fencing batch 3: global takeover mode (design §3.3 path 1 /
// §3.5) in c1-d1-data-delta-adapter.mjs, route B (Yi 2026-12-12):
// RECOVERY is the freeze equivalent -- source D1/RECOVERY/20, seed
// D1/RECOVERY/20, activation RECOVERY -> D1_ACTIVE/21. The final test
// produces the source row through the real single-writer-authority
// state machine (D1_ACTIVE/19 -> RECOVERY/20), never a direct INSERT.
//
// The source is an in-memory better-sqlite3 BWH (platform_writer_authority
// singleton, id = 1); the target is an in-memory better-sqlite3 D1 seeded
// with the REAL migration 0020 file, so the seed goes through the real
// insert guard and the activation through the real transition trigger.
// No network, no real D1, no production state. verifyTarget is NOT called
// anywhere here -- its behaviour stays pinned by
// c1-d1-verify-target.test.mjs, and the happy path below would fail if the
// takeover touched the Agent-domain event tables (they do not exist in
// these fixtures).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createD1DataDeltaAdapter,
  createGlobalTakeoverAdapter,
  GLOBAL_TAKEOVER_SOURCE_SQL,
  GLOBAL_TAKEOVER_TARGET_SQL,
} from '../services/platform/c1/c1-d1-data-delta-adapter.mjs';
import {
  ensureWriterAuthority,
  readWriterAuthority,
  transitionWriterAuthority,
} from '../services/platform/single-writer-authority.mjs';

const DB = createRequire(import.meta.url)('better-sqlite3');
const FREEZE_DIGEST = 'c'.repeat(64);
const SNAPSHOT_DIGEST = 'b'.repeat(64);
const FREEZE_REF = 'T3-freeze-ref';
const FIXED_NOW = () => new Date('2026-12-12T00:00:00.000Z');

const RECEIPT = Object.freeze({
  transitionId: 'takeover-global-1',
  approver: 'yi',
  freezeReceiptRef: FREEZE_REF,
  freezeDigest: FREEZE_DIGEST,
  snapshotDigest: SNAPSHOT_DIGEST,
  frozenEpoch: 20,
  initialEpoch: 19,
});

// D1-shaped shim: query + atomic batch, same shape as the delta adapter
// tests. `hooks.beforeBatch` may mutate the db (race injection).
function makeShim(db, hooks = {}) {
  const query = async (sql, params = []) => db.prepare(sql).all(...params);
  const batch = async (statements) => {
    if (hooks.beforeBatch) await hooks.beforeBatch(statements);
    const run = db.transaction(() => statements.map(({ sql, params }) => {
      const info = db.prepare(sql).run(...(params ?? []));
      return { changes: info.changes };
    }));
    return run();
  };
  return { query, batch };
}

function seedSource(db, row = {}) {
  db.exec(`CREATE TABLE platform_writer_authority (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    authority TEXT NOT NULL, phase TEXT NOT NULL, epoch INTEGER NOT NULL,
    updated_at TEXT NOT NULL, receipt_ref TEXT NOT NULL DEFAULT '');`);
  db.prepare(
    'INSERT INTO platform_writer_authority (id, authority, phase, epoch, updated_at, receipt_ref) VALUES (1, ?, ?, ?, ?, ?)',
  ).run(
    row.authority ?? 'D1', row.phase ?? 'RECOVERY', row.epoch ?? 20,
    '2026-12-12T00:00:00.000Z', row.receiptRef ?? FREEZE_REF,
  );
}

const MIGRATION_0020 = readFileSync(
  fileURLToPath(new URL('../../workers/control-plane/migrations/0020_writer_authority_global_slice.sql', import.meta.url)),
  'utf8',
);

function seedTarget(db) {
  // The real migration file, verbatim: tables, all six triggers, and the
  // pre-seeded (1, 0) gate row.
  db.exec(MIGRATION_0020);
}

function fixtures(sourceRow) {
  const source = new DB(':memory:');
  const target = new DB(':memory:');
  seedSource(source, sourceRow);
  seedTarget(target);
  return { source, target };
}

function takeover(source, target, hooks) {
  return createGlobalTakeoverAdapter({
    source: { query: makeShim(source).query },
    target: makeShim(target, hooks),
    now: FIXED_NOW,
  });
}

function readTargetRow(target) {
  return target.prepare(GLOBAL_TAKEOVER_TARGET_SQL).get();
}

function codeOf(promise) {
  return promise.then(
    () => null,
    (error) => error?.code ?? String(error?.message ?? error),
  );
}

test('takeover route B: RECOVERY/20 seed -> D1_ACTIVE/21 activation under the receipt', async () => {
  const { source, target } = fixtures();
  const adapter = takeover(source, target);

  const pre = await adapter.verifyTakeoverPreconditions(RECEIPT);
  assert.equal(pre.source.epoch, 20);
  assert.equal(pre.source.receiptRef, FREEZE_REF);
  assert.equal(pre.target.count, 0);
  assert.equal(pre.target.gateAcceptedEpoch, 0);

  const evidence = await adapter.runTakeover(RECEIPT);
  assert.deepEqual(evidence, {
    transitionId: 'takeover-global-1',
    approver: 'yi',
    from: { authority: 'D1', phase: 'RECOVERY', epoch: 20 },
    to: { authority: 'D1', phase: 'D1_ACTIVE', epoch: 21 },
    receiptRef: FREEZE_DIGEST,
    freezeReceiptRef: FREEZE_REF,
    snapshotDigest: SNAPSHOT_DIGEST,
    verifiedAt: '2026-12-12T00:00:00.000Z',
  });

  // The seed row's receiptRef equals the freeze digest, and the row reads
  // back as the activated global row.
  assert.deepEqual(readTargetRow(target), {
    authority: 'D1', phase: 'D1_ACTIVE', epoch: 21, receipt_ref: FREEZE_DIGEST,
  });
  // The gate is untouched by the takeover (still the initial 0).
  assert.equal(
    target.prepare('SELECT accepted_epoch FROM platform_writer_gate_global WHERE singleton = 1').get().accepted_epoch,
    0,
  );
  // The source BWH row is untouched (read-only from the takeover side).
  assert.deepEqual(
    source.prepare(GLOBAL_TAKEOVER_SOURCE_SQL).get(),
    { authority: 'D1', phase: 'RECOVERY', epoch: 20, receipt_ref: FREEZE_REF },
  );
});

test('takeover: verifyTarget is untouched and never invoked by the takeover', async () => {
  // The Agent-domain adapter still exposes verifyTarget, and its
  // behaviour is pinned by c1-d1-verify-target.test.mjs (not re-asserted
  // here). The takeover fixtures carry no Agent-domain event tables, so
  // any call into verifyTarget would throw -- the happy path passing
  // proves the takeover never calls it.
  const { source, target } = fixtures();
  const delta = createD1DataDeltaAdapter({
    session: makeShim(target),
    pinned: { target: 't', version: 'v', intent: 'i', source: 's', scope: 'global-takeover' },
    now: FIXED_NOW,
  });
  assert.equal(typeof delta.verifyTarget, 'function');
  const evidence = await takeover(source, target).runTakeover(RECEIPT);
  assert.equal(evidence.to.epoch, 21);
});

test('takeover: precondition failures, one by one', async () => {
  // Source not in RECOVERY (still D1_ACTIVE/19: the freeze never happened).
  {
    const { source, target } = fixtures({ authority: 'D1', phase: 'D1_ACTIVE', epoch: 19 });
    assert.equal(
      await codeOf(takeover(source, target).verifyTakeoverPreconditions(RECEIPT)),
      'takeover_source_not_recovery',
    );
    assert.equal(await codeOf(takeover(source, target).runTakeover(RECEIPT)), 'takeover_source_not_recovery');
  }
  // Route A shape (BWH/FROZEN/20) is refused: route B is the only path.
  {
    const { source, target } = fixtures({ authority: 'BWH', phase: 'FROZEN', epoch: 20 });
    assert.equal(
      await codeOf(takeover(source, target).verifyTakeoverPreconditions(RECEIPT)),
      'takeover_source_not_recovery',
    );
    assert.equal(await codeOf(takeover(source, target).runTakeover(RECEIPT)), 'takeover_source_not_recovery');
  }
  // Source in RECOVERY at the wrong epoch (21, not the receipt's 20).
  {
    const { source, target } = fixtures({ epoch: 21 });
    assert.equal(
      await codeOf(takeover(source, target).verifyTakeoverPreconditions(RECEIPT)),
      'takeover_source_not_recovery',
    );
  }
  // Freeze receipt not in place: source row carries a different ref.
  {
    const { source, target } = fixtures({ receiptRef: 'T1-other-ref' });
    assert.equal(
      await codeOf(takeover(source, target).verifyTakeoverPreconditions(RECEIPT)),
      'takeover_freeze_receipt_mismatch',
    );
  }
  // Freeze receipt not in place: source row carries an empty ref.
  {
    const { source, target } = fixtures({ receiptRef: '' });
    assert.equal(
      await codeOf(takeover(source, target).verifyTakeoverPreconditions(RECEIPT)),
      'takeover_freeze_receipt_mismatch',
    );
  }
  // Target table absent (migration 0020 not applied).
  {
    const source = new DB(':memory:');
    const target = new DB(':memory:');
    seedSource(source);
    assert.equal(
      await codeOf(takeover(source, target).verifyTakeoverPreconditions(RECEIPT)),
      'takeover_target_unavailable',
    );
  }
  // Target gate row missing (not a fresh 0020 target).
  {
    const { source, target } = fixtures();
    target.prepare('DELETE FROM platform_writer_gate_global WHERE singleton = 1').run();
    assert.equal(
      await codeOf(takeover(source, target).verifyTakeoverPreconditions(RECEIPT)),
      'takeover_target_not_fresh',
    );
  }
  // Malformed receipts: bad digests, bad ids, epoch arithmetic broken.
  {
    const { source, target } = fixtures();
    const adapter = takeover(source, target);
    for (const bad of [
      { ...RECEIPT, freezeDigest: 'not-hex' },
      { ...RECEIPT, snapshotDigest: 'b'.repeat(63) },
      { ...RECEIPT, transitionId: '' },
      { ...RECEIPT, approver: '' },
      { ...RECEIPT, freezeReceiptRef: '' },
      { ...RECEIPT, frozenEpoch: 20, initialEpoch: 20 },
      { ...RECEIPT, frozenEpoch: 21, initialEpoch: 19 },
      { ...RECEIPT, frozenEpoch: 0, initialEpoch: -1 },
    ]) {
      assert.equal(await codeOf(adapter.verifyTakeoverPreconditions(bad)), 'takeover_receipt_invalid');
    }
    assert.equal(await codeOf(adapter.verifyTakeoverPreconditions(null)), 'takeover_receipt_invalid');
    assert.equal(await codeOf(adapter.verifyTakeoverPreconditions({})), 'takeover_receipt_invalid');
  }
  // Source row missing entirely, and source row malformed (two rows).
  {
    const source = new DB(':memory:');
    const target = new DB(':memory:');
    seedTarget(target);
    source.exec(`CREATE TABLE platform_writer_authority (
      id INTEGER PRIMARY KEY CHECK (id = 1), authority TEXT NOT NULL,
      phase TEXT NOT NULL, epoch INTEGER NOT NULL, updated_at TEXT NOT NULL,
      receipt_ref TEXT NOT NULL DEFAULT '');`);
    assert.equal(
      await codeOf(takeover(source, target).verifyTakeoverPreconditions(RECEIPT)),
      'takeover_source_unavailable',
    );
  }
});

test('takeover: exactly-once -- a second run refuses, and a race between verify and seed is refused by the guard', async () => {
  const { source, target } = fixtures();
  const adapter = takeover(source, target);
  await adapter.runTakeover(RECEIPT);
  assert.equal(
    await codeOf(adapter.verifyTakeoverPreconditions(RECEIPT)),
    'takeover_already_seeded',
  );
  assert.equal(await codeOf(adapter.runTakeover(RECEIPT)), 'takeover_already_seeded');
  // The activated row is unchanged by the refused re-run.
  assert.deepEqual(readTargetRow(target), {
    authority: 'D1', phase: 'D1_ACTIVE', epoch: 21, receipt_ref: FREEZE_DIGEST,
  });

  // Race: preconditions pass, then a seed row lands before the seed batch.
  const { source: source2, target: target2 } = fixtures();
  const racy = takeover(source2, target2, {
    beforeBatch: async (statements) => {
      if (statements[0]?.sql.startsWith('INSERT INTO platform_writer_authority_global')) {
        target2.prepare(
          "INSERT INTO platform_writer_authority_global (singleton, authority, phase, epoch, changed_at, receipt_ref) VALUES (1, 'D1', 'RECOVERY', 20, '2026-12-12T00:00:00.000Z', ?)",
        ).run('f'.repeat(64));
      }
    },
  });
  assert.equal(await codeOf(racy.runTakeover(RECEIPT)), 'takeover_seed_denied');
  // The racer's row is the one in place; the takeover wrote nothing.
  assert.equal(readTargetRow(target2).receipt_ref, 'f'.repeat(64));
  assert.equal(readTargetRow(target2).phase, 'RECOVERY');
});

test('takeover: the 0020 guards the takeover relies on refuse illegal moves directly', async () => {
  const { source, target } = fixtures();
  await takeover(source, target).runTakeover(RECEIPT);
  // A second seed INSERT is refused exactly-once, even with a receipt.
  assert.throws(
    () => target.prepare(
      "INSERT INTO platform_writer_authority_global (singleton, authority, phase, epoch, changed_at, receipt_ref) VALUES (1, 'D1', 'RECOVERY', 20, '2026-12-12T00:00:00.000Z', ?)",
    ).run(FREEZE_DIGEST),
    /writer_authority_global_insert_denied/,
  );
  // An illegal transition (D1_ACTIVE -> FROZEN) is refused by the trigger.
  assert.throws(
    () => target.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'FROZEN', authority = 'BWH', epoch = 22 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );
  // RECOVERY -> BWH_ACTIVE stays sealed.
  target.prepare(
    "UPDATE platform_writer_authority_global SET phase = 'RECOVERY', epoch = 22 WHERE singleton = 1",
  ).run();
  assert.throws(
    () => target.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'BWH_ACTIVE', authority = 'BWH', epoch = 23 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );
  // The gate still pins accepted_epoch to the live global epoch.
  await assert.rejects(
    makeShim(target).batch([{
      sql: 'INSERT INTO platform_writer_gate_global (singleton, accepted_epoch) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET accepted_epoch = excluded.accepted_epoch',
      params: [21],
    }]),
    /writer_authority_global_denied/,
  );
});

test('takeover: adapter requires transports, and the SQL texts are pinned', async () => {
  assert.throws(() => createGlobalTakeoverAdapter({}), (error) => error.code === 'delta_transport_required');
  assert.throws(
    () => createGlobalTakeoverAdapter({ source: {}, target: {}, now: 'nope' }),
    (error) => error.code === 'delta_transport_required',
  );
  assert.equal(
    GLOBAL_TAKEOVER_SOURCE_SQL,
    'SELECT authority, phase, epoch, receipt_ref FROM platform_writer_authority WHERE id = 1',
  );
  assert.equal(
    GLOBAL_TAKEOVER_TARGET_SQL,
    'SELECT authority, phase, epoch, receipt_ref FROM platform_writer_authority_global WHERE singleton = 1',
  );
});

test('takeover route B: source row produced by the real state machine D1_ACTIVE/19 -> RECOVERY/20 (no INSERT bypass)', async () => {
  const source = new DB(':memory:');
  const target = new DB(':memory:');
  seedTarget(target);
  // Real single-writer-authority code end to end: bootstrap BWH_ACTIVE/1,
  // then only legal transitionWriterAuthority moves. Epoch 19 must land
  // on D1_ACTIVE (odd epochs after the FROZEN/2 -> D1_ACTIVE/3 switch,
  // RECOVERY/D1_ACTIVE alternating), mirroring production BWH.
  ensureWriterAuthority(source, { now: FIXED_NOW });
  transitionWriterAuthority(source, { to: 'FROZEN', expectedEpoch: 1, now: FIXED_NOW });
  transitionWriterAuthority(source, { to: 'D1_ACTIVE', expectedEpoch: 2, now: FIXED_NOW });
  for (let epoch = 3; epoch < 19; epoch += 2) {
    transitionWriterAuthority(source, { to: 'RECOVERY', expectedEpoch: epoch, now: FIXED_NOW });
    transitionWriterAuthority(source, { to: 'D1_ACTIVE', expectedEpoch: epoch + 1, now: FIXED_NOW });
  }
  const at19 = readWriterAuthority(source);
  assert.deepEqual(
    { authority: at19.authority, phase: at19.phase, epoch: at19.epoch },
    { authority: 'D1', phase: 'D1_ACTIVE', epoch: 19 },
  );
  // The route A freeze is illegal in the real state machine.
  assert.throws(
    () => transitionWriterAuthority(source, { to: 'FROZEN', expectedEpoch: 19, now: FIXED_NOW }),
    (error) => error.code === 'writer_transition_illegal',
  );
  // Route B freeze: T3 D1_ACTIVE/19 -> RECOVERY/20 with the freeze ref.
  const frozen = transitionWriterAuthority(source, {
    to: 'RECOVERY', expectedEpoch: 19, receiptRef: FREEZE_REF, now: FIXED_NOW,
  });
  assert.deepEqual(
    { authority: frozen.authority, phase: frozen.phase, epoch: frozen.epoch, receiptRef: frozen.receiptRef },
    { authority: 'D1', phase: 'RECOVERY', epoch: 20, receiptRef: FREEZE_REF },
  );
  // RECOVERY -> BWH_ACTIVE stays sealed in the real state machine too.
  assert.throws(
    () => transitionWriterAuthority(source, { to: 'BWH_ACTIVE', expectedEpoch: 20, now: FIXED_NOW }),
    (error) => error.code === 'writer_transition_blocked',
  );
  // The takeover consumes exactly this source row.
  const evidence = await takeover(source, target).runTakeover(RECEIPT);
  assert.deepEqual(evidence.from, { authority: 'D1', phase: 'RECOVERY', epoch: 20 });
  assert.deepEqual(evidence.to, { authority: 'D1', phase: 'D1_ACTIVE', epoch: 21 });
  assert.deepEqual(readTargetRow(target), {
    authority: 'D1', phase: 'D1_ACTIVE', epoch: 21, receipt_ref: FREEZE_DIGEST,
  });
  // Source mirror stays RECOVERY/20.
  const mirror = readWriterAuthority(source);
  assert.deepEqual(
    { authority: mirror.authority, phase: mirror.phase, epoch: mirror.epoch },
    { authority: 'D1', phase: 'RECOVERY', epoch: 20 },
  );
});
