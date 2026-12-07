// E9 adapter-level contract tests (plan §10.1, R-1–R-14).
//
// The target is an in-memory better-sqlite3 database seeded with the REAL
// D-5 state tables (platform_writer_authority / platform_writer_gate /
// c1_target_event / c1_target_return), the checkpoint table, and the
// production guard table + trigger (c1_delta_guard / c1_delta_guard_fail),
// so `verifyTarget` and the fail-batch guard run against the real shapes.
// Data tables are the `c1_rehearsal_*` synthetic tables, as in the #982
// drill tests. No network, no real D1, no production state.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {createD1ProjectionDigest, digestProjection, Q12_DIGEST_PARAMETERS} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {createD1DataDeltaAdapter, runD1FinalDelta} from '../services/platform/c1/c1-d1-data-delta-adapter.mjs';
import {computeOps, CHECKPOINT_TABLE} from '../services/platform/c1/c1-d1-delta-apply.mjs';
import {runLocalFinalDelta} from '../services/platform/c1/c1-final-delta-local.mjs';

const DB = createRequire(import.meta.url)('better-sqlite3');
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const HEX64 = 'a'.repeat(64);
const BASIS = 'b'.repeat(64);
const FREEZE = 'c'.repeat(64);
const INTENT = 'e9-test-intent';
const PINNED = {target: 'e9-test-target', version: 'e9-test', intent: INTENT, source: 'e9-test-source', scope: 'e9-test'};
const DESTINATION = {snapshotId: 'e9-test', manifestDigest: HEX64, freezeDigest: FREEZE, cutoff: '2026-12-05T12:00:00.000Z', targetUuid: 'e9-test-target', workerVersion: 'e9-test'};
const BASIS_INPUT = {frozenEpoch: 1, initialEpoch: 0, basisHash: BASIS, prepareProof: HEX64};
const GUARD = {authorityTable: 'platform_writer_authority', guardedTable: 'c1_delta_guard', guardedColumn: 'epoch_check', frozenEpoch: 1};
const FIXED_NOW = () => new Date('2026-12-06T00:00:00.000Z');

const MAPPING = {
  c1_rehearsal_rows: {pk: ['id'], columns: ['value', 'n']},
  c1_rehearsal_multi: {pk: ['a', 'b'], columns: ['v']},
};
const MAP = Object.keys(MAPPING).sort().map(name => ({name, ...MAPPING[name]}));

function sqliteQuery(db) {
  return async (sql, params = []) => db.prepare(sql).all(...params);
}

// D1-shaped shim: query + atomic batch. `hooks.beforeBatch` may mutate the
// db (race injection) or throw; `hooks.afterCommitThrow` throws after the
// transaction commits (M-2b). Same shape as the #982 drill tests.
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

function seedTarget(db, rows, multi) {
  db.exec(`CREATE TABLE platform_writer_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), authority TEXT NOT NULL, phase TEXT NOT NULL, epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE platform_writer_gate (singleton INTEGER PRIMARY KEY CHECK(singleton=1), accepted_epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE c1_target_event (intent TEXT NOT NULL, kind TEXT NOT NULL, basis TEXT, proof TEXT, source_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, changed_at TEXT, PRIMARY KEY (intent, kind));
    CREATE TABLE c1_target_return (intent TEXT NOT NULL PRIMARY KEY, basis TEXT, proof TEXT, source_proof TEXT, recovery_proof TEXT, activation_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, accepted_epoch INTEGER);
    CREATE TABLE ${CHECKPOINT_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), plan_id TEXT NOT NULL, applied_seq INTEGER NOT NULL CHECK(applied_seq>=0));
    CREATE TABLE c1_delta_guard (id INTEGER PRIMARY KEY CHECK(id=1), epoch_check INTEGER NOT NULL DEFAULT 0);
    INSERT INTO c1_delta_guard (id, epoch_check) VALUES (1, 0);
    CREATE TRIGGER c1_delta_guard_fail BEFORE UPDATE ON c1_delta_guard BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;
    CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));
    INSERT INTO platform_writer_authority VALUES (1, 'BWH', 'FROZEN', 1, '2026-12-05T00:00:00.000Z');
    INSERT INTO platform_writer_gate VALUES (1, 0, '2026-12-05T00:00:00.000Z');`);
  db.prepare(`INSERT INTO c1_target_event VALUES (?, 'prepare', ?, ?, ?, 0, 1, '2026-12-05T00:00:00.000Z')`)
    .run(INTENT, BASIS, HEX64, FREEZE);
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
  baseline.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  // The frozen source must be able to hold a CHECK-violating row (R-5):
  // the batch aborts on the TARGET-side CHECK when the op lands, so the
  // frozen table carries no CHECK. All other frozen rows stay valid.
  frozen.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER);
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  const r = baseline.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  for (const row of BASE_ROWS) r.run(...row);
  const m = baseline.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  for (const row of BASE_MULTI) m.run(...row);
  const r2 = frozen.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  for (const row of FINAL_ROWS) r2.run(...row);
  const m2 = frozen.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  for (const row of FINAL_MULTI) m2.run(...row);
  seedTarget(target, BASE_ROWS, BASE_MULTI);
  return {baseline, frozen, target};
}

async function projectionsFor(mapping, baseline, frozen, targetShim) {
  const map = Object.keys(mapping).sort().map(name => ({name, ...mapping[name]}));
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(mapping, Object.keys(mapping))).projection;
  const reader2 = createD1ProjectionDigest({query: sqliteQuery(frozen)});
  const final = (await reader2.projectionDigest(mapping, Object.keys(mapping))).projection;
  const targetReader = createD1ProjectionDigest({query: targetShim.query});
  return {map, base, final, readTargetProjection: async () => (await targetReader.projectionDigest(mapping, Object.keys(mapping))).projection};
}

async function projections(baseline, frozen, targetShim) {
  return projectionsFor(MAPPING, baseline, frozen, targetShim);
}

function makeAdapter(shim, overrides = {}) {
  return createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW, ...overrides});
}

function runInput(adapter, base, final, overrides = {}) {
  return {
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT, ...overrides,
  };
}

function checkpointSeq(target) {
  const row = target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get();
  return row ? row.s : null;
}

test('R-1 empty delta (0 op) completes, gate PASS, checkpoint 0', async () => {
  const {baseline, target} = fixtureDbs();
  const shim = makeShim(target);
  const adapter = makeAdapter(shim);
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  const result = await runD1FinalDelta(runInput(adapter, base, base));
  assert.equal(result.completed, true);
  assert.equal(result.verified, true);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(result.delta.replay.journalHead, 0);
  assert.equal(result.appliedSeq, 0);
  assert.equal(checkpointSeq(target), 0);
});

test('R-2 single-table mixed insert/update/delete, checkpoint equals op count', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const adapter = makeAdapter(shim);
  const rowsMapping = {c1_rehearsal_rows: MAPPING.c1_rehearsal_rows};
  const {map, base, final} = await projectionsFor(rowsMapping, baseline, frozen, shim);
  assert.equal(computeOps(base, final).length, 3);
  const result = await runD1FinalDelta({
    adapter, map, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(result.completed, true);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(result.delta.comparison.sourceExportDigest, result.delta.comparison.targetExportDigest);
  assert.equal(checkpointSeq(target), 3);
});

test('R-3 multi-table mixed ops incl. composite pk, guard params 8', async () => {
  const quotaMapping = {
    ...MAPPING,
    c1_rehearsal_quota: {pk: ['a', 'b'], columns: ['v', 'w', 'x']},
  };
  const baseline = new DB(':memory:');
  const frozen = new DB(':memory:');
  const target = new DB(':memory:');
  for (const db of [baseline, frozen]) {
    db.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
      CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));
      CREATE TABLE c1_rehearsal_quota (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, w TEXT, x TEXT, PRIMARY KEY (a, b));`);
  }
  const seed = db => {
    db.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)').run('a', 'before', 1);
    db.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)').run('x', 2, 'two');
    db.prepare('INSERT INTO c1_rehearsal_quota VALUES (?, ?, ?, ?, ?)').run('x', 1, 'one', 'uno', '1');
  };
  seed(baseline);
  frozen.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)').run('a', 'after', 1);
  frozen.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)').run('x', 2, 'TWO');
  frozen.prepare('INSERT INTO c1_rehearsal_quota VALUES (?, ?, ?, ?, ?)').run('x', 1, 'ONE', 'uno', '1');
  frozen.prepare('INSERT INTO c1_rehearsal_quota VALUES (?, ?, ?, ?, ?)').run('y', 2, 'two', 'dos', '2');
  seedTarget(target, [['a', 'before', 1]], [['x', 2, 'two']]);
  target.exec(`CREATE TABLE c1_rehearsal_quota (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, w TEXT, x TEXT, PRIMARY KEY (a, b));`);
  target.prepare('INSERT INTO c1_rehearsal_quota VALUES (?, ?, ?, ?, ?)').run('x', 1, 'one', 'uno', '1');
  const shim = makeShim(target);
  const {map, base, final} = await projectionsFor(quotaMapping, baseline, frozen, shim);
  // Ops: multi update (1) + quota update + quota insert (2) + rows update (1) = 4.
  assert.equal(computeOps(base, final).length, 4);
  // Capture every batch to check the composite-pk guard parameter count.
  const seen = [];
  const recordingBatch = async statements => { seen.push(statements); return shim.batch(statements); };
  const adapter2 = createD1DataDeltaAdapter({session: {query: shim.query, batch: recordingBatch}, pinned: PINNED, now: FIXED_NOW});
  const result = await runD1FinalDelta({
    adapter: adapter2, map, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(result.completed, true);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(result.delta.comparison.sourceExportDigest, result.delta.comparison.targetExportDigest);
  assert.equal(checkpointSeq(target), 4);
  const quotaWrite = seen.flat().find(s => s.sql.startsWith('UPDATE "c1_rehearsal_quota" SET'));
  assert.ok(quotaWrite, 'quota UPDATE statement captured');
  // SET 3 (v, w, x) + guard 5 (a, b, v, w, x) = 8 parameters.
  assert.equal(quotaWrite.params.length, 8);
});

test('R-4 equivalence: D1 adapter digests equal the local runner on the same fixture', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const adapter = makeAdapter(shim);
  const {base, final} = await projections(baseline, frozen, shim);
  const d1 = await runD1FinalDelta(runInput(adapter, base, final));
  assert.equal(d1.completed, true);
  assert.equal(d1.gate.verdict, 'PASS');
  const localTarget = new DB(':memory:');
  seedTarget(localTarget, BASE_ROWS, BASE_MULTI);
  const localExpected = {...DESTINATION, baseExportDigest: hash(base)};
  const context = {snapshotId: DESTINATION.snapshotId, manifestDigest: HEX64, freezeDigest: FREEZE, cutoff: DESTINATION.cutoff};
  const local = runLocalFinalDelta({
    baseline, frozenSource: frozen, target: localTarget, mapping: MAPPING,
    expected: localExpected,
    readFrozenSource: () => ({phase: 'FROZEN', ...context}),
    readTarget: () => ({phase: 'FROZEN', targetUuid: DESTINATION.targetUuid, workerVersion: DESTINATION.workerVersion, ...context}),
  });
  assert.equal(local.gate.verdict, 'PASS');
  assert.equal(d1.delta.comparison.targetExportDigest, local.delta.comparison.targetExportDigest);
  assert.equal(d1.delta.sourceExportDigest, local.delta.sourceExportDigest);
  assert.equal(d1.delta.source.journalDigest, local.delta.source.journalDigest);
});

test('R-5 op fails mid-run (batch constraint failure): checkpoint stops at k, resume converges', async () => {
  // Genuine batch-internal failure: the frozen row violates the rows-table
  // CHECK (n >= 0), so the op-2 batch aborts inside the transaction.
  {
    const {baseline, frozen, target} = fixtureDbs();
    frozen.prepare(`UPDATE c1_rehearsal_rows SET n=-1 WHERE id='a'`).run();
    const shim = makeShim(target);
    const adapter = makeAdapter(shim);
    const {base, final} = await projections(baseline, frozen, shim);
    await assert.rejects(() => runD1FinalDelta(runInput(adapter, base, final)),
      e => /CHECK constraint failed/.test(e.message));
    // Ops 0-1 applied; the failing op (index 2) did not land.
    assert.equal(checkpointSeq(target), 2);
    assert.equal(target.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'before');
  }
  // Resume convergence after an injected batch failure at op 1.
  {
    const {baseline, frozen, target} = fixtureDbs();
    const hooks = {};
    const shim = makeShim(target, hooks);
    const adapter = makeAdapter(shim);
    const {base, final} = await projections(baseline, frozen, shim);
    let batchCalls = 0;
    hooks.beforeBatch = async () => {
      batchCalls += 1;
      if (batchCalls === 3) throw new Error('UNIQUE constraint failed: c1_rehearsal_multi');
    };
    await assert.rejects(() => runD1FinalDelta(runInput(adapter, base, final)),
      e => /UNIQUE constraint failed/.test(e.message));
    assert.equal(batchCalls, 3);
    assert.equal(checkpointSeq(target), 1);
    assert.equal(target.prepare(`SELECT COUNT(*) AS c FROM c1_rehearsal_multi WHERE a='y'`).get().c, 0);
    hooks.beforeBatch = null;
    const resumed = await runD1FinalDelta(runInput(adapter, base, final));
    assert.equal(resumed.completed, true);
    assert.equal(resumed.gate.verdict, 'PASS');
    assert.equal(checkpointSeq(target), 5);
  }
});

test('R-6 batch call failure (M-2): before-commit and after-commit both resume without redo', async () => {
  // M-2a: the batch call throws before executing — the op never landed.
  {
    const {baseline, frozen, target} = fixtureDbs();
    const shim = makeShim(target);
    const adapter = makeAdapter(shim);
    const {base, final} = await projections(baseline, frozen, shim);
    let calls = 0;
    const throwingBatch = async statements => {
      calls += 1;
      if (calls === 2) throw new Error('simulated transport failure before commit');
      return shim.batch(statements);
    };
    const adapter2 = createD1DataDeltaAdapter({session: {query: shim.query, batch: throwingBatch}, pinned: PINNED, now: FIXED_NOW});
    await assert.rejects(() => runD1FinalDelta(runInput(adapter2, base, final)),
      e => e.message === 'simulated transport failure before commit');
    assert.equal(checkpointSeq(target), 0);
    const resumed = await runD1FinalDelta(runInput(adapter, base, final));
    assert.equal(resumed.completed, true);
    assert.equal(resumed.gate.verdict, 'PASS');
  }
  // M-2b: the batch call throws after the transaction commits — the op landed.
  {
    const {baseline, frozen, target} = fixtureDbs();
    const hooks = {};
    const shim = makeShim(target, hooks);
    const adapter = makeAdapter(shim);
    const {base, final} = await projections(baseline, frozen, shim);
    let calls = 0;
    const countingBatch = async statements => {
      calls += 1;
      if (calls === 2) hooks.afterCommitThrow = new Error('simulated transport failure after commit');
      return shim.batch(statements);
    };
    const adapter2 = createD1DataDeltaAdapter({session: {query: shim.query, batch: countingBatch}, pinned: PINNED, now: FIXED_NOW});
    await assert.rejects(() => runD1FinalDelta(runInput(adapter2, base, final)),
      e => e.message === 'simulated transport failure after commit');
    // Call 1 was the checkpoint init; call 2 was op 0, so applied_seq is 1.
    assert.equal(checkpointSeq(target), 1);
    const resumed = await runD1FinalDelta(runInput(adapter, base, final));
    assert.equal(resumed.completed, true);
    assert.equal(resumed.gate.verdict, 'PASS');
    assert.equal(resumed.delta.comparison.targetExportDigest, hash(final));
  }
});

test('R-7 externally changed target row stops the run, checkpoint unmoved', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const {base, final} = await projections(baseline, frozen, shim);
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
  const adapter = createD1DataDeltaAdapter({session: {query: mutatingQuery, batch: countingBatch}, pinned: PINNED, now: FIXED_NOW});
  await assert.rejects(() => runD1FinalDelta(runInput(adapter, base, final)),
    e => e.code === 'delta_unexpected_target_row');
  assert.equal(mutated, true);
  // Ops 0-1 (multi table, unaffected) applied; the tampered rows-table op
  // stopped the run, so the checkpoint sits exactly before it.
  assert.equal(checkpointSeq(target), 2);
});

test('R-8 tampered checkpoint stops the run, never rebuilds', async () => {
  async function runOneOp() {
    const {baseline, frozen, target} = fixtureDbs();
    const shim = makeShim(target);
    const adapter = makeAdapter(shim);
    const {base, final} = await projections(baseline, frozen, shim);
    let once = 0;
    const interruptAfter = async () => { once += 1; if (once === 1) throw new Error('stop after first op'); };
    await assert.rejects(() => runD1FinalDelta(runInput(adapter, base, final, {afterCommit: interruptAfter})));
    assert.equal(checkpointSeq(target), 1);
    return {baseline, frozen, target, shim, adapter, base, final};
  }
  // plan_id tampered.
  {
    const f = await runOneOp();
    f.target.prepare(`UPDATE ${CHECKPOINT_TABLE} SET plan_id='tampered' WHERE id=1`).run();
    await assert.rejects(() => runD1FinalDelta(runInput(f.adapter, f.base, f.final)),
      e => e.code === 'delta_checkpoint_mismatch');
    assert.equal(checkpointSeq(f.target), 1);
  }
  // applied_seq too large.
  {
    const f = await runOneOp();
    f.target.prepare(`UPDATE ${CHECKPOINT_TABLE} SET applied_seq=99 WHERE id=1`).run();
    await assert.rejects(() => runD1FinalDelta(runInput(f.adapter, f.base, f.final)),
      e => e.code === 'delta_checkpoint_mismatch');
  }
  // applied_seq too small: the projection no longer matches the prefix.
  {
    const f = await runOneOp();
    f.target.prepare(`UPDATE ${CHECKPOINT_TABLE} SET applied_seq=0 WHERE id=1`).run();
    await assert.rejects(() => runD1FinalDelta(runInput(f.adapter, f.base, f.final)),
      e => e.code === 'delta_checkpoint_rows_mismatch');
  }
  // Row deleted: treated as a first run, the target projection no longer
  // equals the baseline — and the row is NOT rebuilt.
  {
    const f = await runOneOp();
    f.target.prepare(`DELETE FROM ${CHECKPOINT_TABLE} WHERE id=1`).run();
    await assert.rejects(() => runD1FinalDelta(runInput(f.adapter, f.base, f.final)),
      e => e.code === 'delta_target_base_mismatch');
    assert.equal(f.target.prepare(`SELECT COUNT(*) AS c FROM ${CHECKPOINT_TABLE}`).get().c, 0);
  }
});

test('R-9 race between point check and batch is caught by the guard, checkpoint does not advance', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const hooks = {};
  const shim = makeShim(target, hooks);
  const adapter = makeAdapter(shim);
  const {base, final} = await projections(baseline, frozen, shim);
  // Ops run in map order: op 0 and op 1 touch the multi table, op 2 is the
  // rows-table update of id 'a'. Mutate 'a' on the 4th batch call (init,
  // op 0, op 1, op 2) — after op 2's point check passed, before its batch
  // runs — so only the batch-internal guard can catch it.
  let batchCalls = 0;
  hooks.beforeBatch = async () => {
    batchCalls += 1;
    if (batchCalls === 4) {
      target.prepare(`UPDATE c1_rehearsal_rows SET value='raced' WHERE id='a'`).run();
      hooks.beforeBatch = null;
    }
  };
  await assert.rejects(() => runD1FinalDelta(runInput(adapter, base, final)),
    e => e.code === 'delta_unexpected_target_row');
  assert.equal(batchCalls, 4);
  assert.equal(target.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'raced');
  // The guard caught it AND the checkpoint did not move: the op write
  // matched 0 rows, so the post-state predicate kept applied_seq at 2.
  assert.equal(checkpointSeq(target), 2);
  target.prepare(`UPDATE c1_rehearsal_rows SET value='before' WHERE id='a'`).run();
  const resumed = await runD1FinalDelta(runInput(adapter, base, final));
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
});

test('R-10 limits: widest table 47 params passes, 101 params stops, 2 MB row stops', async () => {
  // (a) Widest table, guard form: SET 23 + guard 24 = 47 parameters.
  {
    const target = new DB(':memory:');
    seedTarget(target, [], []);
    const cols = Array.from({length: 23}, (_, i) => 'c' + String(i + 1).padStart(2, '0'));
    target.exec(`CREATE TABLE c1_rehearsal_wide (id TEXT PRIMARY KEY, ${cols.map(c => `"${c}" TEXT`).join(',')});`);
    const before = ['w1', ...cols.map((_, i) => 'v' + (i + 1))];
    const after = ['w1', ...cols.map((_, i) => 'V' + (i + 1))];
    target.prepare(`INSERT INTO c1_rehearsal_wide VALUES (${before.map(() => '?').join(',')})`).run(...before);
    target.prepare(`INSERT INTO ${CHECKPOINT_TABLE} VALUES (1, 'p', 0)`).run();
    const shim = makeShim(target);
    const adapter = makeAdapter(shim);
    const seen = [];
    const recordingBatch = async statements => { seen.push(statements); return shim.batch(statements); };
    const adapter2 = createD1DataDeltaAdapter({session: {query: shim.query, batch: recordingBatch}, pinned: PINNED, now: FIXED_NOW});
    const tableDef = {name: 'c1_rehearsal_wide', pk: ['id'], columns: cols};
    const op = {table: 'c1_rehearsal_wide', key: JSON.stringify(['w1']), before, after};
    const out = await adapter2.applyOp(op, tableDef, {plan_id: 'p', applied_seq: 0}, GUARD);
    assert.deepEqual(out, {appliedSeq: 1});
    assert.equal(seen[0][1].params.length, 47);
    assert.equal(checkpointSeq(target), 1);
    assert.equal(target.prepare(`SELECT "c01" AS v FROM c1_rehearsal_wide WHERE id='w1'`).get().v, 'V1');
  }
  // (b) 101 parameters: SET 50 + guard 51 exceeds the 100-parameter cap.
  {
    const target = new DB(':memory:');
    seedTarget(target, [], []);
    const cols = Array.from({length: 50}, (_, i) => 'c' + String(i + 1).padStart(2, '0'));
    target.exec(`CREATE TABLE c1_rehearsal_fat (id TEXT PRIMARY KEY, ${cols.map(c => `"${c}" TEXT`).join(',')});`);
    const before = ['w1', ...cols.map((_, i) => 'v' + (i + 1))];
    const after = ['w1', ...cols.map((_, i) => 'V' + (i + 1))];
    target.prepare(`INSERT INTO c1_rehearsal_fat VALUES (${before.map(() => '?').join(',')})`).run(...before);
    target.prepare(`INSERT INTO ${CHECKPOINT_TABLE} VALUES (1, 'p', 0)`).run();
    const shim = makeShim(target);
    const adapter = makeAdapter(shim);
    const tableDef = {name: 'c1_rehearsal_fat', pk: ['id'], columns: cols};
    const op = {table: 'c1_rehearsal_fat', key: JSON.stringify(['w1']), before, after};
    await assert.rejects(() => adapter.applyOp(op, tableDef, {plan_id: 'p', applied_seq: 0}, GUARD),
      e => e.code === 'delta_d1_limit_exceeded');
    assert.equal(target.prepare(`SELECT "c01" AS v FROM c1_rehearsal_fat WHERE id='w1'`).get().v, 'v1');
    assert.equal(checkpointSeq(target), 0);
  }
  // (c) A single row over the 2 MB row cap fails closed on read.
  {
    const db = new DB(':memory:');
    db.exec(`CREATE TABLE c1_rehearsal_big (id TEXT PRIMARY KEY, payload TEXT);`);
    db.prepare('INSERT INTO c1_rehearsal_big VALUES (?, ?)').run('big', 'x'.repeat(2 * 1024 * 1024 + 1));
    const shim = makeShim(db);
    const adapter = makeAdapter(shim);
    await assert.rejects(
      () => adapter.readProjection([{name: 'c1_rehearsal_big', pk: ['id'], columns: ['payload']}]),
      e => e.code === 'delta_d1_limit_exceeded');
  }
});

test('R-11 pagination: small pages read the same projection as one full read', async () => {
  const db = new DB(':memory:');
  db.exec(`CREATE TABLE c1_rehearsal_many (id TEXT PRIMARY KEY, v TEXT);`);
  const insert = db.prepare('INSERT INTO c1_rehearsal_many VALUES (?, ?)');
  const rows = [];
  for (let i = 0; i < 2500; i++) rows.push(['k' + String(i).padStart(4, '0'), 'v' + i]);
  const insertMany = db.transaction(list => { for (const row of list) insert.run(...row); });
  insertMany(rows);
  const shim = makeShim(db);
  const tableDef = {name: 'c1_rehearsal_many', pk: ['id'], columns: ['v']};
  const small = createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW, pageRows: 100});
  const full = createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW});
  const pSmall = await small.readProjection([tableDef]);
  const pFull = await full.readProjection([tableDef]);
  assert.equal(pSmall[0][1].length, 2500);
  assert.equal(pFull[0][1].length, 2500);
  assert.equal(digestProjection(pSmall), digestProjection(pFull));
  // No dropped or duplicated rows: keys are unique and cover the range.
  const keys = pSmall[0][1].map(([k]) => k);
  assert.equal(new Set(keys).size, 2500);
  assert.equal(keys[0], JSON.stringify(['k0000']));
  assert.equal(keys[2499], JSON.stringify(['k2499']));
});

test('R-12 interrupt-resume, two rounds: op-boundary interrupt and mid-batch failure', async () => {
  // Round 1: interrupt at the op boundary (afterCommit), then resume.
  {
    const {baseline, frozen, target} = fixtureDbs();
    const shim = makeShim(target);
    const adapter = makeAdapter(shim);
    const {base, final} = await projections(baseline, frozen, shim);
    let throws = 0;
    const interruptAfter = async seq => { if (seq === 2) { throws += 1; throw new Error('simulated interrupt after commit 2'); } };
    await assert.rejects(() => runD1FinalDelta(runInput(adapter, base, final, {afterCommit: interruptAfter})),
      e => e.message === 'simulated interrupt after commit 2');
    assert.equal(throws, 1);
    assert.equal(checkpointSeq(target), 2);
    const resumed = await runD1FinalDelta(runInput(adapter, base, final));
    assert.equal(resumed.completed, true);
    assert.equal(resumed.gate.verdict, 'PASS');
    assert.equal(resumed.delta.comparison.targetExportDigest, hash(final));
  }
  // Round 2: interrupt inside a batch call (M-2), then resume.
  {
    const {baseline, frozen, target} = fixtureDbs();
    const hooks = {};
    const shim = makeShim(target, hooks);
    const adapter = makeAdapter(shim);
    const {base, final} = await projections(baseline, frozen, shim);
    let calls = 0;
    const countingBatch = async statements => {
      calls += 1;
      if (calls === 3) hooks.afterCommitThrow = new Error('simulated transport failure mid-run');
      return shim.batch(statements);
    };
    const adapter2 = createD1DataDeltaAdapter({session: {query: shim.query, batch: countingBatch}, pinned: PINNED, now: FIXED_NOW});
    await assert.rejects(() => runD1FinalDelta(runInput(adapter2, base, final)),
      e => e.message === 'simulated transport failure mid-run');
    // Calls 1-2 were init + op 0; call 3 was op 1, which landed.
    assert.equal(checkpointSeq(target), 2);
    const resumed = await runD1FinalDelta(runInput(adapter, base, final));
    assert.equal(resumed.completed, true);
    assert.equal(resumed.gate.verdict, 'PASS');
  }
});

test('R-13 enumeration vs journal double-count: empty diff is recorded, not a counter-case', async () => {
  const {baseline, target} = fixtureDbs();
  const shim = makeShim(target);
  const adapter = makeAdapter(shim);
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  // The frozen projection is identical to the baseline: a delete-then-rebuild
  // of the same value and an update-then-revert leave no enumerated op.
  const result = await runD1FinalDelta(runInput(adapter, base, base));
  assert.equal(result.completed, true);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(result.opsTotal, 0);
  assert.equal(result.delta.replay.journalHead, 0);
  // The known gap, recorded rather than hidden: a journal that listed the
  // four transient steps (delete + rebuild, update + revert) would digest
  // differently from the enumerated empty op sequence.
  const journalOps = [
    {table: 'c1_rehearsal_rows', key: JSON.stringify(['a']), before: ['a', 'before', 1], after: null},
    {table: 'c1_rehearsal_rows', key: JSON.stringify(['a']), before: null, after: ['a', 'before', 1]},
    {table: 'c1_rehearsal_rows', key: JSON.stringify(['b']), before: ['b', 'obsolete', 2], after: ['b', 'changed', 2]},
    {table: 'c1_rehearsal_rows', key: JSON.stringify(['b']), before: ['b', 'changed', 2], after: ['b', 'obsolete', 2]},
  ];
  const journalDigest = hash([DESTINATION, hash(base), hash(base), MAP, journalOps]);
  assert.notEqual(result.delta.source.journalDigest, journalDigest);
  assert.equal(result.delta.source.journalDigest, hash([DESTINATION, hash(base), hash(base), MAP, []]));
});

test('R-14 final check: readFinalProjection re-verifies, digests match, observedAt >= completedAt', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const adapter = makeAdapter(shim);
  const {base, final} = await projections(baseline, frozen, shim);
  const result = await runD1FinalDelta(runInput(adapter, base, final));
  assert.equal(result.completed, true);
  assert.equal(result.delta.comparison.verdict, 'PASS');
  assert.equal(result.delta.comparison.unsanctioned, 0);
  assert.equal(result.delta.comparison.targetExportDigest, result.delta.comparison.sourceExportDigest);
  assert.ok(Date.parse(result.delta.target.observedAt) >= Date.parse(result.delta.replay.completedAt));
  const {rows, digest} = await adapter.readFinalProjection(MAP, DESTINATION, BASIS_INPUT);
  assert.equal(digest, hash(final));
  assert.equal(digestProjection(rows), hash(final));
  // After the authority moves out of FROZEN, the final check refuses: no
  // completed result, no export digest, no PASS evidence from this call.
  // The phase flip must carry the matching authority (D1): the readback
  // shape check pairs authority/phase first, and BWH/D1_ACTIVE is rejected
  // as target_readback_invalid before the frozen check is reached.
  target.prepare(`UPDATE platform_writer_authority SET phase='D1_ACTIVE', authority='D1' WHERE singleton=1`).run();
  await assert.rejects(() => adapter.readFinalProjection(MAP, DESTINATION, BASIS_INPUT),
    e => e.code === 'delta_target_not_frozen_or_wrong');
});

test('R-0 max-ops cap: partial run returns max_ops_per_invocation, resume finishes', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const adapter = makeAdapter(shim);
  const {base, final} = await projections(baseline, frozen, shim);
  const partial = await runD1FinalDelta(runInput(adapter, base, final, {maxOps: 2}));
  assert.equal(partial.completed, false);
  assert.equal(partial.reason, 'max_ops_per_invocation');
  assert.equal(partial.appliedSeq, 2);
  assert.equal(partial.verified, undefined);
  assert.equal(checkpointSeq(target), 2);
  const done = await runD1FinalDelta(runInput(adapter, base, final));
  assert.equal(done.completed, true);
  assert.equal(done.gate.verdict, 'PASS');
  // The frozen cap itself: the adapter defaults to the ruled 385.
  assert.equal(Q12_DIGEST_PARAMETERS.MAX_OPS_PER_INVOCATION, 385);
});
