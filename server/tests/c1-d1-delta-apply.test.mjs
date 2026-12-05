// Q12(a) drill-path regression: first-stage D1 apply over injected
// transports, with a better-sqlite3 shim standing in for D1. The shim runs
// every batch in one transaction (D1 batch atomicity) and supports the
// BEFORE UPDATE trigger used by the D-5c trigger-form guard, so the guard,
// resume, and interrupt paths are proven locally before the isolated-D1
// drill runs them over REST.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {createD1ProjectionDigest} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {createD1DeltaApplier, computeOps, applyExpectedProjection, CHECKPOINT_TABLE} from '../services/platform/c1/c1-d1-delta-apply.mjs';
import {runLocalFinalDelta} from '../services/platform/c1/c1-final-delta-local.mjs';

const DB = createRequire(import.meta.url)('better-sqlite3');
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');

const MAPPING = {
  c1_rehearsal_rows: {pk: ['id'], columns: ['value', 'n']},
  c1_rehearsal_multi: {pk: ['a', 'b'], columns: ['v']},
};
const MAP = Object.keys(MAPPING).sort().map(name => ({name, ...MAPPING[name]}));
const ALLOWED = Object.keys(MAPPING);
const GUARD = {authorityTable: 'c1_rehearsal_authority', guardedTable: 'c1_rehearsal_guarded', guardedColumn: 'x', frozenEpoch: 1};
const HEX64 = 'a'.repeat(64);
const EXPECTED = {
  snapshotId: 's2s-test', manifestDigest: HEX64, freezeDigest: HEX64,
  cutoff: '2026-12-05T12:00:00.000Z', targetUuid: 'q12a-drill-target', workerVersion: 'q12a-test',
  baseExportDigest: '',
};

function sqliteQuery(db) {
  return async (sql, params = []) => db.prepare(sql).all(...params);
}

// D1-shaped shim: query + atomic batch. `hooks.beforeBatch` may mutate the
// db (R-9 race injection) or throw after the transaction commits (M-2b).
function makeShim(db, hooks = {}) {
  const query = sqliteQuery(db);
  const batch = async statements => {
    if (hooks.beforeBatch) await hooks.beforeBatch(statements);
    const run = db.transaction(() => statements.map(({sql, params}) => {
      const info = db.prepare(sql).run(...(params ?? []));
      return {changes: info.changes};
    }));
    const results = run();
    if (hooks.afterCommitThrow) {
      const error = hooks.afterCommitThrow;
      hooks.afterCommitThrow = null;
      throw error;
    }
    return results;
  };
  return {query, batch};
}

function seedD1(db, rows, multi) {
  db.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER);
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));
    CREATE TABLE ${CHECKPOINT_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), plan_id TEXT NOT NULL, applied_seq INTEGER NOT NULL CHECK(applied_seq>=0));
    CREATE TABLE c1_rehearsal_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), phase TEXT NOT NULL, epoch INTEGER NOT NULL);
    CREATE TABLE c1_rehearsal_guarded (id INTEGER PRIMARY KEY CHECK(id=1), x TEXT NOT NULL);
    INSERT INTO c1_rehearsal_authority VALUES (1, 'FROZEN', 1);
    INSERT INTO c1_rehearsal_guarded VALUES (1, 'g');
    CREATE TRIGGER c1_rehearsal_guarded_no_update BEFORE UPDATE ON c1_rehearsal_guarded BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;`);
  const r = db.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  for (const row of rows) r.run(...row);
  const m = db.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  for (const row of multi) m.run(...row);
}

const BASE_ROWS = [['a', 'before', 1], ['b', 'obsolete', 2], ['c', null, 0]];
const BASE_MULTI = [['x', 1, 'one'], ['x', 2, 'two']];
const FINAL_ROWS = [['a', 'after', 1], ['c', null, 0], ['d', 'new', 7]];
const FINAL_MULTI = [['x', 1, 'one'], ['x', 2, 'TWO'], ['y', 1, 'three']];

function fixtureDbs() {
  const baseline = new DB(':memory:');
  const frozen = new DB(':memory:');
  const target = new DB(':memory:');
  for (const db of [baseline, frozen]) {
    db.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER);
      CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  }
  const r = baseline.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  for (const row of BASE_ROWS) r.run(...row);
  const m = baseline.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  for (const row of BASE_MULTI) m.run(...row);
  const r2 = frozen.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  for (const row of FINAL_ROWS) r2.run(...row);
  const m2 = frozen.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  for (const row of FINAL_MULTI) m2.run(...row);
  seedD1(target, BASE_ROWS, BASE_MULTI);
  return {baseline, frozen, target};
}

async function projections(baseline, frozen, targetShim) {
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(MAPPING, ALLOWED)).projection;
  const reader2 = createD1ProjectionDigest({query: sqliteQuery(frozen)});
  const final = (await reader2.projectionDigest(MAPPING, ALLOWED)).projection;
  const targetReader = createD1ProjectionDigest({query: targetShim.query});
  return {base, final, readTargetProjection: async () => (await targetReader.projectionDigest(MAPPING, ALLOWED)).projection};
}

function expectedWithBase(base) {
  return {...EXPECTED, baseExportDigest: hash(base)};
}

test('Q12 apply: mixed insert/update/delete + composite pk completes, gate PASS', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  assert.equal(computeOps(base, final).length, 5);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  const result = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  });
  assert.equal(result.completed, true);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(result.delta.comparison.sourceExportDigest, result.delta.comparison.targetExportDigest);
  assert.equal(target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get().s, 5);
});

test('Q12 apply: empty delta completes with checkpoint 0 and gate PASS', async () => {
  const {baseline, target} = fixtureDbs();
  const shim = makeShim(target);
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(MAPPING, ALLOWED)).projection;
  const targetReader = createD1ProjectionDigest({query: shim.query});
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  const result = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: base,
    expected: expectedWithBase(base), guard: GUARD,
    readTargetProjection: async () => (await targetReader.projectionDigest(MAPPING, ALLOWED)).projection,
  });
  assert.equal(result.completed, true);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(result.delta.replay.journalHead, 0);
});

test('Q12 apply: interrupt via afterCommit, then resume converges (R-12)', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  let throws = 0;
  const interruptAfter = async seq => { if (seq === 2) { throws += 1; throw new Error('simulated interrupt after commit 2'); } };
  await assert.rejects(() => applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection, afterCommit: interruptAfter,
  }), e => e.message === 'simulated interrupt after commit 2');
  assert.equal(throws, 1);
  assert.equal(target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get().s, 2);
  const resumed = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
  assert.equal(resumed.delta.comparison.targetExportDigest, hash(final));
});

test('Q12 apply: batch call fails after commit (M-2b), resume does not redo the op', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const hooks = {};
  const shim = makeShim(target, hooks);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  let calls = 0;
  const countingBatch = async statements => {
    calls += 1;
    if (calls === 2) hooks.afterCommitThrow = new Error('simulated transport failure after commit');
    return shim.batch(statements);
  };
  const applier2 = createD1DeltaApplier({query: shim.query, batch: countingBatch});
  await assert.rejects(() => applier2.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  }), e => e.message === 'simulated transport failure after commit');
  // The op landed (checkpoint advanced past it) even though the call failed.
  // Call 1 was the checkpoint init; call 2 was op 0, so applied_seq is 1.
  assert.equal(target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get().s, 1);
  const resumed = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
});

test('Q12 apply: externally changed target row stops the run, checkpoint unmoved (R-7)', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  // Tamper after setup (checkpoint init) but before the first op's
  // point check, so the point check itself must catch it.
  let batches = 0;
  const countingBatch = async statements => { const out = await shim.batch(statements); batches += 1; return out; };
  let mutated = false;
  const mutatingQuery = async (sql, params = []) => {
    if (!mutated && batches >= 1) {
      target.prepare(`UPDATE c1_rehearsal_rows SET value='tampered' WHERE id='a'`).run();
      mutated = true;
    }
    return shim.query(sql, params);
  };
  const applier2 = createD1DeltaApplier({query: mutatingQuery, batch: countingBatch});
  await assert.rejects(() => applier2.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  }), e => e.code === 'delta_unexpected_target_row');
  assert.equal(mutated, true);
  // Ops 0-1 (multi table, unaffected) applied; the tampered rows-table
  // op stopped the run, so the checkpoint sits exactly before it.
  assert.equal(target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get().s, 2);
});

test('Q12 apply: row changed between point check and batch is caught by the guard (R-9)', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const hooks = {};
  const shim = makeShim(target, hooks);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  // Ops run in map order: op 0 and op 1 touch the multi table, op 2 is
  // the rows-table update of id 'a'. Mutate 'a' on the 4th batch call
  // (init, op 0, op 1, op 2) — after op 2's point check passed, before
  // its batch runs — so only the batch-internal guard can catch it.
  let batchCalls = 0;
  hooks.beforeBatch = async () => {
    batchCalls += 1;
    if (batchCalls === 4) {
      target.prepare(`UPDATE c1_rehearsal_rows SET value='raced' WHERE id='a'`).run();
      hooks.beforeBatch = null;
    }
  };
  await assert.rejects(() => applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  }), e => e.code === 'delta_unexpected_target_row');
  assert.equal(batchCalls, 4);
  assert.equal(target.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'raced');
  // The guard caught it AND the checkpoint did not move: the op write
  // matched 0 rows, so the post-state predicate kept applied_seq at 2.
  // (Without the post-state predicate the same batch would have committed
  // applied_seq=3 with the op unapplied — data/checkpoint divergence.)
  assert.equal(target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get().s, 2);
  // Once the raced row is restored, resume converges from the same point.
  target.prepare(`UPDATE c1_rehearsal_rows SET value='before' WHERE id='a'`).run();
  const resumed = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
});

test('Q12 apply: tampered checkpoint stops the run, never rebuilds (R-8)', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  // First run one op so a checkpoint row exists, then tamper it.
  let once = 0;
  const interruptAfter = async () => { once += 1; if (once === 1) throw new Error('stop after first op'); };
  await assert.rejects(() => applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection, afterCommit: interruptAfter,
  }));
  assert.equal(target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get().s, 1);
  target.prepare(`UPDATE ${CHECKPOINT_TABLE} SET applied_seq=99 WHERE id=1`).run();
  await assert.rejects(() => applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  }), e => e.code === 'delta_checkpoint_mismatch');
  target.prepare(`DELETE FROM ${CHECKPOINT_TABLE} WHERE id=1`).run();
  await assert.rejects(() => applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  }), e => e.code === 'delta_target_base_mismatch');
});

test('Q12 apply: trigger-form guard fails the batch whole, data and checkpoint unchanged', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  target.prepare(`UPDATE c1_rehearsal_authority SET phase='D1_ACTIVE' WHERE singleton=1`).run();
  await assert.rejects(() => applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  }), e => e.code === 'delta_target_not_frozen_or_wrong');
  assert.equal(target.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'before');
  assert.equal(target.prepare(`SELECT COUNT(*) AS c FROM ${CHECKPOINT_TABLE}`).get().c, 0);
  // Restore authority: the same run now completes.
  target.prepare(`UPDATE c1_rehearsal_authority SET phase='FROZEN' WHERE singleton=1`).run();
  const resumed = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
});

test('Q12 apply: MAX_OPS cap stops mid-run, resume finishes', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  const partial = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection, maxOps: 2,
  });
  assert.equal(partial.completed, false);
  assert.equal(partial.reason, 'max_ops_per_invocation');
  assert.equal(partial.appliedSeq, 2);
  const done = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  });
  assert.equal(done.completed, true);
  assert.equal(done.gate.verdict, 'PASS');
});

test('Q12 apply: final digest equals the local runner on the same fixture', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  const d1 = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: expectedWithBase(base), guard: GUARD, readTargetProjection,
  });
  assert.equal(d1.completed, true);
  // Local run on three SQLite handles with the same baseline/frozen data.
  const localTarget = new DB(':memory:');
  seedD1(localTarget, BASE_ROWS, BASE_MULTI);
  const localExpected = {
    snapshotId: 's2s-test', manifestDigest: HEX64, freezeDigest: HEX64,
    cutoff: '2026-12-05T12:00:00.000Z', targetUuid: 'q12a-drill-target', workerVersion: 'q12a-test',
    baseExportDigest: hash(base),
  };
  const context = {snapshotId: localExpected.snapshotId, manifestDigest: HEX64, freezeDigest: HEX64, cutoff: localExpected.cutoff};
  const local = runLocalFinalDelta({
    baseline, frozenSource: frozen, target: localTarget, mapping: MAPPING,
    expected: localExpected,
    readFrozenSource: () => ({phase: 'FROZEN', ...context}),
    readTarget: () => ({phase: 'FROZEN', targetUuid: localExpected.targetUuid, workerVersion: localExpected.workerVersion, ...context}),
  });
  assert.equal(local.gate.verdict, 'PASS');
  assert.equal(d1.delta.comparison.targetExportDigest, local.delta.comparison.targetExportDigest);
  assert.equal(d1.delta.source.journalDigest, local.delta.source.journalDigest);
});
