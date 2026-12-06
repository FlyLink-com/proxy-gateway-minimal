// `verifyTarget`专项 (plan §10.2: D-5 v2 §12 V-1–V-10 + two additional
// regressions: the S1/read() sync constraint (D-5f) and the `verified`
// attribution (D-5d)).
//
// The target is an in-memory better-sqlite3 database seeded with the REAL
// D-5 state tables. Each test starts from a frozen target and perturbs one
// aspect of it. No network, no real D1, no production state.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {createD1ProjectionDigest} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {createD1DataDeltaAdapter, runD1FinalDelta, C1_DELTA_TARGET_S1_SQL} from '../services/platform/c1/c1-d1-data-delta-adapter.mjs';
import {createD1SignedReceiptAdapter} from '../services/platform/c1/c1-d1-signed-receipt.mjs';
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
const FIXED_NOW = () => new Date('2026-12-06T00:00:00.000Z');

const MAPPING = {
  c1_rehearsal_rows: {pk: ['id'], columns: ['value', 'n']},
  c1_rehearsal_multi: {pk: ['a', 'b'], columns: ['v']},
};
const MAP = Object.keys(MAPPING).sort().map(name => ({name, ...MAPPING[name]}));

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

// Seed the real D-5 state tables + checkpoint + guard + data tables.
// Options perturb exactly one aspect of the frozen target.
function seedTarget(db, opts = {}) {
  const {
    phase = 'FROZEN', authority = 'BWH', epoch = 1, acceptedEpoch = 0,
    basis = BASIS, proof = HEX64, sourceProof = FREEZE, priorEpoch = 0, nextEpoch = 1,
    extraEvents = [], returnRows = [], rows = [['a', 'before', 1], ['b', 'obsolete', 2], ['c', null, 0]],
    multi = [['x', 1, 'one'], ['x', 2, 'two']],
  } = opts;
  db.exec(`CREATE TABLE platform_writer_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), authority TEXT NOT NULL, phase TEXT NOT NULL, epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE platform_writer_gate (singleton INTEGER PRIMARY KEY CHECK(singleton=1), accepted_epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE c1_target_event (intent TEXT NOT NULL, kind TEXT NOT NULL, basis TEXT, proof TEXT, source_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, changed_at TEXT, PRIMARY KEY (intent, kind));
    CREATE TABLE c1_target_return (intent TEXT NOT NULL PRIMARY KEY, basis TEXT, proof TEXT, source_proof TEXT, recovery_proof TEXT, activation_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, accepted_epoch INTEGER);
    CREATE TABLE ${CHECKPOINT_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), plan_id TEXT NOT NULL, applied_seq INTEGER NOT NULL CHECK(applied_seq>=0));
    CREATE TABLE c1_delta_guard (id INTEGER PRIMARY KEY CHECK(id=1), epoch_check INTEGER NOT NULL DEFAULT 0);
    INSERT INTO c1_delta_guard (id, epoch_check) VALUES (1, 0);
    CREATE TRIGGER c1_delta_guard_fail BEFORE UPDATE ON c1_delta_guard BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;
    CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  // Authority / gate rows are inserted with bound parameters below so the
  // values stay auditable in this fixture.
  db.prepare(`INSERT INTO platform_writer_authority VALUES (1, ?, ?, ?, '2026-12-05T00:00:00.000Z')`).run(authority, phase, epoch);
  db.prepare(`INSERT INTO platform_writer_gate VALUES (1, ?, '2026-12-05T00:00:00.000Z')`).run(acceptedEpoch);
  const insertEvent = db.prepare(`INSERT INTO c1_target_event VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-05T00:00:00.000Z')`);
  insertEvent.run(INTENT, 'prepare', basis, proof, sourceProof, priorEpoch, nextEpoch);
  for (const [kind, eBasis, eProof, eSource, ePrior, eNext] of extraEvents) {
    insertEvent.run(INTENT, kind, eBasis, eProof, eSource, ePrior, eNext);
  }
  const insertReturn = db.prepare('INSERT INTO c1_target_return VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const row of returnRows) insertReturn.run(...row);
  const r = db.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  for (const row of rows) r.run(...row);
  const m = db.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  for (const row of multi) m.run(...row);
}

function makeAdapter(shim, pinned = PINNED) {
  return createD1DataDeltaAdapter({session: shim, pinned, now: FIXED_NOW});
}

function verify(adapter, destination = DESTINATION, basis = BASIS_INPUT) {
  return adapter.verifyTarget(destination, basis);
}

test('V-1 setup target is BWH_ACTIVE (never prepared): stops, no checkpoint, no op', async () => {
  const db = new DB(':memory:');
  seedTarget(db, {phase: 'BWH_ACTIVE', extraEvents: []});
  // A never-prepared target has no prepare row at all.
  db.prepare(`DELETE FROM c1_target_event WHERE intent=?`).run(INTENT);
  const shim = makeShim(db);
  const adapter = makeAdapter(shim);
  await assert.rejects(() => verify(adapter), e => e.code === 'delta_target_not_frozen_or_wrong');
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${CHECKPOINT_TABLE}`).get().c, 0);
});

test('V-2 setup phase FROZEN but epoch differs from frozenEpoch', async () => {
  const db = new DB(':memory:');
  seedTarget(db, {epoch: 2});
  const adapter = makeAdapter(makeShim(db));
  await assert.rejects(() => verify(adapter), e => e.code === 'delta_target_not_frozen_or_wrong');
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${CHECKPOINT_TABLE}`).get().c, 0);
});

test('V-3 operator basis hash differs from the stored basis: stops (binding holds)', async () => {
  const db = new DB(':memory:');
  seedTarget(db, {basis: 'd'.repeat(64)});
  const adapter = makeAdapter(makeShim(db));
  // The stored basis was changed after the operator computed its hash, so
  // the comparison must fail: the basis comparison binds all 14 fields.
  await assert.rejects(() => verify(adapter), e => e.code === 'delta_target_not_frozen_or_wrong');
});

test('V-4 prepareProof differs by one character: stops', async () => {
  const db = new DB(':memory:');
  seedTarget(db);
  const adapter = makeAdapter(makeShim(db));
  const tampered = {...BASIS_INPUT, prepareProof: 'e'.repeat(64)};
  await assert.rejects(() => verify(adapter, DESTINATION, tampered),
    e => e.code === 'delta_target_not_frozen_or_wrong');
});

test('V-5 event_count 2 / activation present: stops; contradictory readback is a shape error', async () => {
  // (a) A second event row (activate): count 2, activation proof present.
  {
    const db = new DB(':memory:');
    seedTarget(db, {extraEvents: [['activate', BASIS, HEX64, FREEZE, 0, 1]]});
    const adapter = makeAdapter(makeShim(db));
    await assert.rejects(() => verify(adapter), e => e.code === 'delta_target_not_frozen_or_wrong');
  }
  // (b) Exactly one event row, but it is an activate row: count 1 with a
  // non-null activation proof contradicts itself -> shape error.
  {
    const db = new DB(':memory:');
    seedTarget(db, {extraEvents: [['activate', BASIS, HEX64, FREEZE, 0, 1]]});
    db.prepare(`DELETE FROM c1_target_event WHERE intent=? AND kind='prepare'`).run(INTENT);
    const adapter = makeAdapter(makeShim(db));
    await assert.rejects(() => verify(adapter), e => e.code === 'target_readback_invalid');
  }
});

test('V-6 accepted_epoch is 1: stops', async () => {
  const db = new DB(':memory:');
  seedTarget(db, {acceptedEpoch: 1});
  const adapter = makeAdapter(makeShim(db));
  await assert.rejects(() => verify(adapter), e => e.code === 'delta_target_not_frozen_or_wrong');
});

test('V-7 authority flips to D1_ACTIVE after setup: batch aborts whole, op uncommitted, resume converges', async () => {
  const db = new DB(':memory:');
  // The target data matches the baseline used below (one row per table).
  seedTarget(db, {rows: [['a', 'before', 1]], multi: [['x', 2, 'two']]});
  const hooks = {};
  const shim = makeShim(db, hooks);
  const adapter = makeAdapter(shim);
  // The direct check names the cutover: a D1_ACTIVE target must never run.
  // The phase flip must carry the matching authority (D1): the readback
  // shape check pairs authority/phase first, and BWH/D1_ACTIVE is rejected
  // as target_readback_invalid before the frozen check is reached.
  db.prepare(`UPDATE platform_writer_authority SET phase='D1_ACTIVE', authority='D1' WHERE singleton=1`).run();
  await assert.rejects(() => verify(adapter),
    e => e.code === 'delta_target_not_frozen_or_wrong' && /切流已发生/.test(e.message));
  db.prepare(`UPDATE platform_writer_authority SET phase='FROZEN', authority='BWH' WHERE singleton=1`).run();
  // Full-run variant: flip the authority after setup, before op 0's batch.
  const baseline = new DB(':memory:');
  const frozen = new DB(':memory:');
  for (const d of [baseline, frozen]) {
    d.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
      CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  }
  baseline.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)').run('a', 'before', 1);
  baseline.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)').run('x', 2, 'two');
  frozen.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)').run('a', 'after', 1);
  frozen.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)').run('x', 2, 'two');
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  const reader2 = createD1ProjectionDigest({query: sqliteQuery(frozen)});
  const final = (await reader2.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  let batchCalls = 0;
  hooks.beforeBatch = async () => {
    batchCalls += 1;
    if (batchCalls === 2) {
      db.prepare(`UPDATE platform_writer_authority SET phase='D1_ACTIVE' WHERE singleton=1`).run();
      hooks.beforeBatch = null;
    }
  };
  await assert.rejects(() => runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  }), e => e.code === 'delta_target_not_frozen_or_wrong');
  assert.equal(batchCalls, 2);
  assert.equal(db.prepare(`SELECT value AS v FROM c1_rehearsal_rows WHERE id='a'`).get().v, 'before');
  assert.equal(db.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get().s, 0);
  // Restore FROZEN: the resume re-runs setup from scratch and completes.
  db.prepare(`UPDATE platform_writer_authority SET phase='FROZEN' WHERE singleton=1`).run();
  const resumed = await runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
});

test('V-8 pinned target/version are echo only: tampering them does not affect verification', async () => {
  const db = new DB(':memory:');
  seedTarget(db);
  const tamperedPinned = {...PINNED, target: 'tampered-target', version: 'tampered-version'};
  const adapter = makeAdapter(makeShim(db), tamperedPinned);
  // Passes: target/version are never treated as values read back from the
  // target database; the basis comparison is what binds the target.
  await verify(adapter);
  // Negative control: a different intent finds no prepare row.
  const wrongIntent = createD1DataDeltaAdapter({
    session: makeShim(db), pinned: {...PINNED, intent: 'other-intent'}, now: FIXED_NOW,
  });
  await assert.rejects(() => verify(wrongIntent), e => e.code === 'delta_target_not_frozen_or_wrong');
});

test('V-9 full run: prepare -> verifyTarget -> all ops -> outcome re-verify -> PASS; state tables untouched', async () => {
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
  seedTarget(target, {rows: [['a', 'before', 1]], multi: [['x', 2, 'two']]});
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  const reader2 = createD1ProjectionDigest({query: sqliteQuery(frozen)});
  const final = (await reader2.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  const snapshot = sql => target.prepare(sql).all();
  const before = {
    authority: snapshot('SELECT * FROM platform_writer_authority'),
    gate: snapshot('SELECT * FROM platform_writer_gate'),
    event: snapshot('SELECT * FROM c1_target_event'),
  };
  const shim = makeShim(target);
  const adapter = makeAdapter(shim);
  const result = await runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(result.completed, true);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(result.verified, true);
  assert.equal(result.delta.comparison.targetExportDigest, hash(final));
  // The three state tables are byte-identical after the run: the executor
  // writes nothing to them (not even changed_at).
  assert.deepEqual(snapshot('SELECT * FROM platform_writer_authority'), before.authority);
  assert.deepEqual(snapshot('SELECT * FROM platform_writer_gate'), before.gate);
  assert.deepEqual(snapshot('SELECT * FROM c1_target_event'), before.event);
});

test('V-10 S1 transport failure: one retry succeeds; persistent failure stops, no delta starts', async () => {
  // (a) The first S1 read throws; the bounded re-read succeeds.
  {
    const db = new DB(':memory:');
    seedTarget(db);
    const shim = makeShim(db);
    let s1Calls = 0;
    let failedOnce = false;
    const flakyQuery = async (sql, params = []) => {
      if (sql.includes('platform_writer_authority')) {
        s1Calls += 1;
        if (!failedOnce) { failedOnce = true; throw new Error('simulated transport failure'); }
      }
      return shim.query(sql, params);
    };
    const adapter = createD1DataDeltaAdapter({session: {query: flakyQuery, batch: shim.batch}, pinned: PINNED, now: FIXED_NOW});
    await verify(adapter);
    assert.equal(s1Calls, 2);
  }
  // (b) The read keeps failing: the run stops after the bounded re-reads
  // and never starts the delta.
  {
    const db = new DB(':memory:');
    seedTarget(db);
    const shim = makeShim(db);
    let s1Calls = 0;
    const deadQuery = async (sql, params = []) => {
      if (sql.includes('platform_writer_authority')) {
        s1Calls += 1;
        throw new Error('simulated persistent transport failure');
      }
      return shim.query(sql, params);
    };
    const adapter = createD1DataDeltaAdapter({session: {query: deadQuery, batch: shim.batch}, pinned: PINNED, now: FIXED_NOW});
    await assert.rejects(() => verify(adapter), e => e.code === 'delta_target_not_frozen_or_wrong');
    assert.equal(s1Calls, 3);
    assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${CHECKPOINT_TABLE}`).get().c, 0);
  }
});

test('regression D-5f: S1 and read() return the same row for the same state', async () => {
  const db = new DB(':memory:');
  seedTarget(db);
  const shim = makeShim(db);
  const adapter = makeAdapter(shim);
  // The receipt channel's read() expects the D1 REST envelope; wrap the
  // SQLite query in it. assureIdentity is stubbed: this test pins the
  // SELECT texts to the same row, not the transport identity check.
  const restQuery = async (sql, params = []) => [
    {success: true, meta: {changes: 0}, results: await shim.query(sql, params)},
  ];
  const receipt = createD1SignedReceiptAdapter({
    pinned: {...PINNED, scope: 'agent-only'},
    publicKey: {type: 'public', asymmetricKeyType: 'ed25519'},
    query: restQuery,
    assureIdentity: async () => true,
  });
  const readBack = await receipt.read(INTENT);
  const rows = await shim.query(C1_DELTA_TARGET_S1_SQL, Array(7).fill(INTENT));
  assert.equal(rows.length, 1);
  const s1 = rows[0];
  assert.deepEqual(
    {authority: s1.authority, phase: s1.phase, epoch: s1.epoch, acceptedEpoch: s1.accepted_epoch,
     eventCount: s1.event_count, prepareProof: s1.prepared, activationProof: s1.activated, abortProof: s1.aborted},
    {authority: readBack.authority, phase: readBack.phase, epoch: readBack.epoch, acceptedEpoch: readBack.acceptedEpoch,
     eventCount: readBack.eventCount, prepareProof: readBack.prepareProof, activationProof: readBack.activationProof, abortProof: readBack.abortProof},
  );
  // The adapter's own verification agrees on the same state.
  await verify(adapter);
});

test('regression D-5d: verified is attached by the entry only after verification passes', async () => {
  // Failing verification: the entry rejects, so no `verified: true` exists
  // anywhere to consume.
  {
    const db = new DB(':memory:');
    seedTarget(db, {phase: 'BWH_ACTIVE'});
    db.prepare(`DELETE FROM c1_target_event WHERE intent=?`).run(INTENT);
    const shim = makeShim(db);
    const adapter = makeAdapter(shim);
    await assert.rejects(() => verify(adapter));
    const reader = createD1ProjectionDigest({query: sqliteQuery(db)});
    const base = (await reader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
    await assert.rejects(() => runD1FinalDelta({
      adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
      baseline: base, frozenSource: base, ...BASIS_INPUT,
    }), e => e.code === 'delta_target_not_frozen_or_wrong');
  }
  // Passing verification: the entry attaches `verified: true` on the
  // result, and `verifyTarget` itself returns void (never attaches it).
  {
    const db = new DB(':memory:');
    seedTarget(db, {rows: [['a', 'before', 1]], multi: []});
    const shim = makeShim(db);
    const adapter = makeAdapter(shim);
    assert.equal(await verify(adapter), undefined);
    const reader = createD1ProjectionDigest({query: sqliteQuery(db)});
    const base = (await reader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
    const result = await runD1FinalDelta({
      adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
      baseline: base, frozenSource: base, ...BASIS_INPUT,
    });
    assert.equal(result.completed, true);
    assert.equal(result.verified, true);
    assert.equal(Object.hasOwn(result.delta, 'verified'), false);
  }
});
