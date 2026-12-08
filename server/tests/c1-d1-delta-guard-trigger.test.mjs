// D-5c trigger-form guard tests (plan §10.3).
//
// The production guard is a BEFORE UPDATE trigger on `c1_delta_guard`:
// when the authority row is not FROZEN at the expected epoch, the
// guard-fire UPDATE matches the guard row, the trigger aborts the whole
// batch, and neither the op write nor the checkpoint advance persists.
// The trigger DDL below is the plan §7.3 draft, executed here ONLY as
// test-fixture setup (the production module contains no DDL; DDL ownership
// is G2/O-7, undecided).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createD1ProjectionDigest} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {createD1DataDeltaAdapter, runD1FinalDelta} from '../services/platform/c1/c1-d1-data-delta-adapter.mjs';
import {CHECKPOINT_TABLE} from '../services/platform/c1/c1-d1-delta-apply.mjs';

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

// DDL draft (plan §7.3), fixture-only. The guard table carries no target
// state — it exists only so the trigger has a row to fire on.
const GUARD_DDL = `
CREATE TABLE IF NOT EXISTS c1_delta_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch_check INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO c1_delta_guard (id, epoch_check) VALUES (1, 0);
CREATE TRIGGER IF NOT EXISTS c1_delta_guard_fail
BEFORE UPDATE ON c1_delta_guard
BEGIN
  SELECT RAISE(ABORT, 'delta_target_not_frozen');
END;`;

function sqliteQuery(db) {
  return async (sql, params = []) => db.prepare(sql).all(...params);
}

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

function seedTarget(db) {
  db.exec(`CREATE TABLE platform_writer_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), authority TEXT NOT NULL, phase TEXT NOT NULL, epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE platform_writer_gate (singleton INTEGER PRIMARY KEY CHECK(singleton=1), accepted_epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE c1_target_event (intent TEXT NOT NULL, kind TEXT NOT NULL, basis TEXT, proof TEXT, source_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, changed_at TEXT, PRIMARY KEY (intent, kind));
    CREATE TABLE c1_target_return (intent TEXT NOT NULL PRIMARY KEY, basis TEXT, proof TEXT, source_proof TEXT, recovery_proof TEXT, activation_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, accepted_epoch INTEGER);
    CREATE TABLE ${CHECKPOINT_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), plan_id TEXT NOT NULL, applied_seq INTEGER NOT NULL CHECK(applied_seq>=0));
    CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  db.exec(GUARD_DDL);
  db.prepare(`INSERT INTO platform_writer_authority VALUES (1, 'BWH', 'FROZEN', 1, '2026-12-05T00:00:00.000Z')`).run();
  db.prepare(`INSERT INTO platform_writer_gate VALUES (1, 0, '2026-12-05T00:00:00.000Z')`).run();
  db.prepare(`INSERT INTO c1_target_event VALUES (?, 'prepare', ?, ?, ?, 0, 1, '2026-12-05T00:00:00.000Z')`)
    .run(INTENT, BASIS, HEX64, FREEZE);
  db.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)').run('a', 'before', 1);
  db.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)').run('x', 2, 'two');
}

function fixtureDbs() {
  const baseline = new DB(':memory:');
  const frozen = new DB(':memory:');
  const target = new DB(':memory:');
  for (const d of [baseline, frozen]) {
    d.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
      CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  }
  baseline.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)').run('a', 'before', 1);
  baseline.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)').run('x', 2, 'two');
  frozen.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)').run('a', 'after', 1);
  frozen.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)').run('x', 2, 'TWO');
  frozen.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)').run('y', 1, 'three');
  seedTarget(target);
  return {baseline, frozen, target};
}

async function projections(baseline, frozen, targetShim) {
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  const reader2 = createD1ProjectionDigest({query: sqliteQuery(frozen)});
  const final = (await reader2.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  return {base, final};
}

function checkpointSeq(target) {
  const row = target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get();
  return row ? row.s : null;
}

test('guard healthy: guard-fire matches 0 rows, is batch statement 1, op + checkpoint commit', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const adapter = createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW});
  const {base, final} = await projections(baseline, frozen, shim);
  const seen = [];
  const recordingBatch = async statements => {
    seen.push(statements);
    const out = await shim.batch(statements);
    return out;
  };
  const adapter2 = createD1DataDeltaAdapter({session: {query: shim.query, batch: recordingBatch}, pinned: PINNED, now: FIXED_NOW});
  const result = await runD1FinalDelta({
    adapter: adapter2, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(result.completed, true);
  assert.equal(result.gate.verdict, 'PASS');
  // Every op batch (3 statements; the checkpoint-init batch has 1) starts
  // with the guard-fire, and the guard row itself is never modified by a
  // healthy run.
  const opBatches = seen.filter(statements => statements.length === 3);
  assert.ok(opBatches.length >= 1);
  for (const statements of opBatches) {
    assert.ok(statements[0].sql.startsWith('UPDATE "c1_delta_guard"'));
  }
  assert.equal(target.prepare(`SELECT epoch_check AS e FROM c1_delta_guard WHERE id=1`).get().e, 0);
  assert.equal(checkpointSeq(target), 3);
});

test('guard authority flipped to D1_ACTIVE: whole batch aborts, data + checkpoint unchanged, resume converges', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const hooks = {};
  const shim = makeShim(target, hooks);
  const adapter = createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW});
  const {base, final} = await projections(baseline, frozen, shim);
  // Flip the authority after setup (checkpoint init, batch call 1) so the
  // next batch's guard-fire is the only thing that can stop the op.
  let batchCalls = 0;
  hooks.beforeBatch = async () => {
    batchCalls += 1;
    if (batchCalls === 2) {
      target.prepare(`UPDATE platform_writer_authority SET phase='D1_ACTIVE' WHERE singleton=1`).run();
      hooks.beforeBatch = null;
    }
  };
  await assert.rejects(() => runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  }), e => e.code === 'delta_target_not_frozen_or_wrong');
  assert.equal(batchCalls, 2);
  assert.equal(target.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'before');
  assert.equal(checkpointSeq(target), 0);
  // Restore FROZEN: the guard passes again and the resume completes. A
  // healthy 3-statement batch reports changes [0, 1, 1] (guard-fire 0,
  // op write 1, checkpoint advance 1).
  target.prepare(`UPDATE platform_writer_authority SET phase='FROZEN' WHERE singleton=1`).run();
  const seen = [];
  const recordingBatch = async statements => {
    const out = await shim.batch(statements);
    seen.push(out.map(r => r.changes));
    return out;
  };
  const adapter2 = createD1DataDeltaAdapter({session: {query: shim.query, batch: recordingBatch}, pinned: PINNED, now: FIXED_NOW});
  const resumed = await runD1FinalDelta({
    adapter: adapter2, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
  assert.deepEqual(seen[0], [0, 1, 1]);
});

test('guard epoch mismatch (epoch = frozenEpoch + 1): same whole-batch rollback', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const shim = makeShim(target);
  const adapter = createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW});
  const {base, final} = await projections(baseline, frozen, shim);
  // Move the authority epoch past the frozen epoch before the first op.
  let batchCalls = 0;
  const flippingBatch = async statements => {
    batchCalls += 1;
    if (batchCalls === 2) {
      target.prepare(`UPDATE platform_writer_authority SET epoch=2 WHERE singleton=1`).run();
    }
    return shim.batch(statements);
  };
  const adapter2 = createD1DataDeltaAdapter({session: {query: shim.query, batch: flippingBatch}, pinned: PINNED, now: FIXED_NOW});
  await assert.rejects(() => runD1FinalDelta({
    adapter: adapter2, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  }), e => e.code === 'delta_target_not_frozen_or_wrong');
  assert.equal(target.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'before');
  assert.equal(checkpointSeq(target), 0);
  // Restore the epoch: the resume completes.
  target.prepare(`UPDATE platform_writer_authority SET epoch=1 WHERE singleton=1`).run();
  const resumed = await runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
});

test('guard trigger missing (DROP TRIGGER): preflight refuses before any write -> delta_guard_missing', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  target.exec(`DROP TRIGGER c1_delta_guard_fail;`);
  const shim = makeShim(target);
  const adapter = createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW});
  const {base, final} = await projections(baseline, frozen, shim);
  // Preflight: the missing trigger is detected before the first op
  // batch, while the authority is still FROZEN — previously this was
  // only detected post-commit in the exposing batch, after an
  // uncovered write had landed. Nothing may be written now.
  await assert.rejects(() => runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  }), e => e.code === 'delta_guard_missing');
  assert.equal(checkpointSeq(target), 0);
  assert.equal(target.prepare(`SELECT v AS v FROM c1_rehearsal_multi WHERE a='x' AND b=2`).get().v, 'two');
  assert.equal(target.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'before');
  // Restore the trigger: the resume re-verifies and completes with no
  // repair of uncovered writes needed.
  target.exec(`CREATE TRIGGER c1_delta_guard_fail BEFORE UPDATE ON c1_delta_guard BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;`);
  const resumed = await runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
});

test('guard trigger that can never fire (WHEN 0 / UPDATE OF other column): preflight refuses (#985 residual)', async () => {
  for (const ddl of [
    `CREATE TRIGGER c1_delta_guard_fail BEFORE UPDATE ON c1_delta_guard WHEN 0 BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;`,
    `CREATE TRIGGER c1_delta_guard_fail BEFORE UPDATE OF id ON c1_delta_guard BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;`,
  ]) {
    const {baseline, frozen, target} = fixtureDbs();
    target.exec(`DROP TRIGGER c1_delta_guard_fail;`);
    target.exec(ddl);
    const shim = makeShim(target);
    const adapter = createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW});
    const {base, final} = await projections(baseline, frozen, shim);
    await assert.rejects(() => runD1FinalDelta({
      adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
      baseline: base, frozenSource: final, ...BASIS_INPUT,
    }), e => e.code === 'delta_guard_missing');
    assert.equal(checkpointSeq(target), 0);
    assert.equal(target.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'before');
  }
});

test('guard static ban: the banned SELECT-form RAISE never appears in the production module', async () => {
  const source = readFileSync(
    new URL('../services/platform/c1/c1-d1-data-delta-adapter.mjs', import.meta.url), 'utf8');
  // The banned form is a SELECT that raises and filters with WHERE NOT
  // EXISTS (D-8 O-2 T1/T2: D1 rejects it at prepare time). The trigger
  // program form (RAISE inside BEFORE UPDATE ... BEGIN ... END) is the
  // only permitted one, and it lives in the DDL draft, not in this module.
  assert.equal(/SELECT\s+RAISE\s*\([^;]*\)\s*WHERE/i.test(source), false);
  // And the module never imports the REST drill transport (the header only
  // names it in the ban comment; the import form must be absent).
  assert.equal(/from\s+['"]\.\/c1-d1-rest-transport\.mjs['"]/.test(source), false);
  assert.equal(/^import.*rest-transport/m.test(source), false);
});
