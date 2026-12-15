// Wiring tests: the D1 REST write transport + the signed-receipt adapter
// through the real cutover runner and the real final-delta adapter.
//
// CI-only: this file imports the runner, the operator's dependencies, the
// adapters and better-sqlite3, so it runs in CI, not in the standalone
// local tree. The fake fetch routes every D1 REST call to a local
// better-sqlite3 database seeded like the runner tests' target DB — no
// real D1, no real token. The fixtures below mirror the runner tests
// (`c1-cutover-runner.test.mjs`: same PINNED / INTENT / basis / seed);
// only the transport and the target are real here, where the runner
// tests used counting fakes.
//
// What this proves (and nothing more):
//   C-1: a dry run through runC1Cutover with the real transport + the
//     real receipt adapter passes every gate, including the transport
//     gate (gate 2) — the transport is bound, not unbound.
//   C-2: runD1FinalDelta with a one-op delta over the transport applies
//     the op, advances the checkpoint, and reports completed.
//   C-3: the unbound case still refuses at the transport gate.
//   C-4: a guard failure over the transport fails the whole batch, the
//     checkpoint stays where it was, and the target row is unchanged.
//
// What this does NOT prove (stated honestly): the receipt adapter's
// `apply` over REST is not exercised here — a full commit needs a real
// Ed25519-signed activate record, which the runner tests' fake source
// cannot produce (its signature is zeros). `apply` over REST rests on
// the E4 drill branch A (15/15 on a real D1); the request shape it uses
// (`queryRaw`, the same `post()` as the read path) IS exercised by C-1.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {createD1ProjectionDigest} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {encode} from '../services/platform/c1/c1-target-offline.mjs';
import {runC1Cutover, CUTOVER_HANDOFF_VERSION} from '../services/platform/c1/c1-cutover-runner.mjs';
import {CHECKPOINT_TABLE} from '../services/platform/c1/c1-d1-delta-apply.mjs';
import {createD1RestWriteTransport} from '../services/platform/c1/c1-d1-rest-write-transport.mjs';
import {createD1SignedReceiptAdapter} from '../services/platform/c1/c1-d1-signed-receipt.mjs';
import {runD1FinalDelta} from '../services/platform/c1/c1-d1-data-delta-adapter.mjs';

const DB = createRequire(import.meta.url)('better-sqlite3');
const digest = x => createHash('sha256').update(encode(x)).digest('hex');

const PINNED = {source: 'bwh-test', target: 'd1-test-target', scope: 'agent-only', version: 'worker-test'};
const INTENT = 'c1-runner-test-intent';
const EXPIRES = Date.parse('2026-12-07T00:00:00.000Z');
const NOW_MS = Date.parse('2026-12-06T12:00:00.000Z');
const T1 = 'c'.repeat(64);
const MANIFEST = 'a'.repeat(64);
const DELTA_D = 'd'.repeat(64);
const VERIF = 'e'.repeat(64);

const MAPPING = {
  c1_rehearsal_rows: {pk: ['id'], columns: ['value', 'n']},
  c1_rehearsal_multi: {pk: ['a', 'b'], columns: ['v']},
};
const MAP = Object.keys(MAPPING).sort().map(name => ({name, ...MAPPING[name]}));
const BASE_ROWS = [['a', 'before', 1], ['b', 'obsolete', 2], ['c', null, 0]];
const BASE_MULTI = [['x', 1, 'one'], ['x', 2, 'two']];

function sqliteQuery(db) {
  return async (sql, params = []) => db.prepare(sql).all(...params);
}

function seedDataTables(db, rows, multi) {
  db.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  const r = db.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  for (const row of rows) r.run(...row);
  const m = db.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  for (const row of multi) m.run(...row);
}

const BASE_PROJECTION = await (async () => {
  const db = new DB(':memory:');
  seedDataTables(db, BASE_ROWS, BASE_MULTI);
  const reader = createD1ProjectionDigest({query: sqliteQuery(db)});
  const {projection} = await reader.projectionDigest(MAPPING, Object.keys(MAPPING));
  db.close();
  return projection;
})();

function seedTargetDb(db, {basisDigest, prepareProof}) {
  db.exec(`CREATE TABLE platform_writer_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), authority TEXT NOT NULL, phase TEXT NOT NULL, epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE platform_writer_gate (singleton INTEGER PRIMARY KEY CHECK(singleton=1), accepted_epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE c1_target_event (intent TEXT NOT NULL, kind TEXT NOT NULL, basis TEXT, proof TEXT, source_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, changed_at TEXT, PRIMARY KEY (intent, kind));
    CREATE TABLE c1_target_return (intent TEXT NOT NULL PRIMARY KEY, basis TEXT, proof TEXT, source_proof TEXT, recovery_proof TEXT, activation_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, accepted_epoch INTEGER);
    CREATE TABLE ${CHECKPOINT_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), plan_id TEXT NOT NULL, applied_seq INTEGER NOT NULL CHECK(applied_seq>=0));
    CREATE TABLE c1_delta_guard (id INTEGER PRIMARY KEY CHECK(id=1), epoch_check INTEGER NOT NULL DEFAULT 0);
    INSERT INTO c1_delta_guard (id, epoch_check) VALUES (1, 0);
    CREATE TRIGGER c1_delta_guard_fail BEFORE UPDATE ON c1_delta_guard BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;
    INSERT INTO platform_writer_authority VALUES (1, 'BWH', 'FROZEN', 1, '2026-12-05T00:00:00.000Z');
    INSERT INTO platform_writer_gate VALUES (1, 0, '2026-12-05T00:00:00.000Z');`);
  seedDataTables(db, BASE_ROWS, BASE_MULTI);
  db.prepare(`INSERT INTO c1_target_event VALUES (?, 'prepare', ?, ?, ?, 0, 1, '2026-12-05T00:00:00.000Z')`)
    .run(INTENT, basisDigest, prepareProof, T1);
}

function makeBasis(overrides = {}) {
  return {...PINNED, intent: INTENT, snapshot: 's2s-runner-test', checkpoint: 's2s-checkpoint-test',
    initialEpoch: 0, frozenEpoch: 1, t1: T1, manifest: MANIFEST, delta: DELTA_D, verification: VERIF,
    expiresAt: EXPIRES, ...overrides};
}

function makeHandoff(overrides = {}) {
  const basis = overrides.basis ?? makeBasis();
  const handoff = {
    version: CUTOVER_HANDOFF_VERSION,
    pinned: {...PINNED},
    basis,
    destination: {snapshotId: basis.snapshot, manifestDigest: MANIFEST, freezeDigest: T1,
      cutoff: '2026-12-06T00:00:00.000Z', targetUuid: PINNED.target, workerVersion: PINNED.version},
    map: MAP,
    baseline: BASE_PROJECTION,
    frozenSource: structuredClone(BASE_PROJECTION),
    reports: {deltaReport: {reportDigest: DELTA_D}, verificationReport: {reportDigest: VERIF},
      freezeReceipt: 'fixture-freeze-receipt', v5PrepareEvidence: {intent: INTENT, observedAt: NOW_MS}},
    handover: {receiptRef: 'fixture-receipt-ref'},
    executor: 'test-executor', reviewer: 'test-reviewer', approvalRecord: 'test-approval-1',
  };
  return {...handoff, ...overrides};
}

function fakeSource() {
  let phase = 'FROZEN', epoch = 1, switches = 0, lastSwitchArgs = null;
  return {
    counts: () => ({switches}),
    lastSwitchArgs: () => lastSwitchArgs,
    setState: (p, e) => { phase = p; epoch = e; },
    coordinator: {switchToD1: args => { switches += 1; lastSwitchArgs = args; phase = 'D1_ACTIVE'; epoch = 2; return {ok: true}; }},
    state: () => ({authority: 'BWH', phase, epoch}),
    signCurrent: (kind, b) => {
      const expect = {prepare: ['FROZEN', b.frozenEpoch], activate: ['D1_ACTIVE', b.frozenEpoch + 1]}[kind];
      if (!expect || phase !== expect[0] || epoch !== expect[1]) throw Object.assign(new Error('c1_receipt_not_current'), {code: 'c1_receipt_not_current'});
      return {record: {...b, kind, sourcePhase: phase, sourceEpoch: epoch, sourceProof: kind === 'prepare' ? b.t1 : 'f'.repeat(64)},
        signature: Buffer.alloc(64)};
    },
  };
}

function tmpLock(t) {
  const directory = mkdtempSync(join(tmpdir(), 'c1-rest-wire-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return join(directory, 'cutover.lock');
}

// Fake D1 REST endpoint backed by a better-sqlite3 database. A body with
// a `params` key is one prepared statement; a body without `params` is
// one multi-statement batch, run inside a transaction so a trigger abort
// rolls the whole batch back — the same atomicity the real D1 gives
// (D-8 T4). A failed batch is reported as a top-level failure carrying
// the server error text, the way the real endpoint reports a trigger
// abort. `hooks.afterBatch(count)` runs after each successful batch.
function splitStatements(sql) {
  const out = [];
  let cur = '', inQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      if (inQuote && sql[i + 1] === "'") { cur += "''"; i += 1; continue; }
      inQuote = !inQuote;
      cur += ch;
      continue;
    }
    if (ch === ';' && !inQuote) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function makeRestFetch(db, hooks = {}) {
  let queries = 0, batches = 0;
  const calls = () => ({queries, batches, total: queries + batches});
  function response(data, status = 200) {
    const buf = Buffer.from(JSON.stringify(data), 'utf8');
    return {
      ok: status >= 200 && status < 300,
      status,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  }
  function runSingle(sql, params) {
    const stmt = db.prepare(sql);
    if (/^\s*(SELECT|WITH)\b/i.test(sql)) {
      return {success: true, meta: {changes: 0, duration: 0}, results: stmt.all(...params)};
    }
    const info = stmt.run(...params);
    return {success: true, meta: {changes: info.changes, duration: 0}, results: []};
  }
  async function fetch(url, init) {
    const body = JSON.parse(init.body);
    if (Array.isArray(body.params)) {
      queries += 1;
      return response({success: true, result: [runSingle(body.sql, body.params)]});
    }
    batches += 1;
    let results;
    try {
      const run = db.transaction(() => splitStatements(body.sql).map(statement => runSingle(statement, [])));
      results = run();
    } catch (error) {
      return response({success: false, errors: [{message: error.message}]}, 400);
    }
    if (typeof hooks.afterBatch === 'function') hooks.afterBatch(batches);
    return response({success: true, result: results});
  }
  return {fetch, calls};
}

function wiringFixture() {
  const basis = makeBasis();
  const source = fakeSource();
  const prepareRecord = source.signCurrent('prepare', basis).record;
  const prepareProof = digest({...prepareRecord, kind: 'prepare', sourcePhase: 'FROZEN', sourceEpoch: basis.frozenEpoch, sourceProof: basis.t1});
  const targetDb = new DB(':memory:');
  seedTargetDb(targetDb, {basisDigest: digest(basis), prepareProof});
  const handoff = makeHandoff({basis});
  return {basis, source, targetDb, handoff, prepareProof};
}

function makeTransport(rest) {
  return createD1RestWriteTransport({accountId: 'acct-test', databaseId: 'db-test', token: 'test-token', fetchImpl: rest.fetch});
}

function makeReceiptTarget(transport) {
  const {publicKey} = generateKeyPairSync('ed25519');
  return createD1SignedReceiptAdapter({
    pinned: {...PINNED, intent: INTENT},
    publicKey,
    query: transport.queryRaw,
    queryReturn: transport.queryRaw,
    now: () => NOW_MS,
    assureIdentity: async id => id === PINNED.target,
  });
}

// A projection row is a [key, values] pair: row[0] is the JSON-stringified
// primary key (e.g. '["a"]'), row[1] is the values array in [pk..., columns...]
// order (['a', 'before', 1]), so the `value` column sits at values[1].
// Comparing row[0] to the bare id never matches and find() returns
// undefined — that was the C-2/C-4 CI failure (TypeError setting '1'
// on undefined). A missing row throws loudly here instead of silently
// passing: a fixture drift must fail the test, not empty it.
function changeRow(frozenSource, id, value) {
  const entry = frozenSource.find(([name]) => name === 'c1_rehearsal_rows');
  const row = entry[1].find(([key]) => key === JSON.stringify([id]));
  if (!row) throw new Error(`changeRow: no such row: ${id}`);
  row[1][1] = value;
  return frozenSource;
}

function deltaInput({transport, basis, prepareProof, handoff, frozenSource}) {
  return {
    session: transport,
    pinned: {...PINNED, intent: INTENT},
    map: MAP,
    destination: handoff.destination,
    baseline: BASE_PROJECTION,
    frozenSource,
    frozenEpoch: 1,
    initialEpoch: 0,
    basisHash: digest(basis),
    prepareProof,
    now: () => new Date(NOW_MS),
  };
}

test('C-1: dry run with the real REST transport + receipt adapter passes the transport gate', async t => {
  const {source, targetDb, handoff} = wiringFixture();
  const rest = makeRestFetch(targetDb);
  const transport = makeTransport(rest);
  const target = makeReceiptTarget(transport);
  const lockPath = tmpLock(t);
  const result = await runC1Cutover({handoff, source, target, session: transport, lockPath,
    nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: false});
  assert.equal(result.status, 'dry-run');
  assert.deepEqual(result.gates, ['handoff', 'transport', 'lock', 'window', 'source', 'target']);
  assert.equal(result.record, null);
  assert.ok(rest.calls().queries >= 1, 'the target read went over the REST transport');
  targetDb.close();
});

test('C-2: runD1FinalDelta over the REST transport applies one op and advances the checkpoint', async () => {
  const {basis, targetDb, handoff, prepareProof} = wiringFixture();
  const rest = makeRestFetch(targetDb);
  const transport = makeTransport(rest);
  const frozenSource = changeRow(structuredClone(BASE_PROJECTION), 'a', 'after');
  const result = await runD1FinalDelta(deltaInput({transport, basis, prepareProof, handoff, frozenSource}));
  assert.equal(result.completed, true);
  assert.equal(result.appliedSeq, 1);
  assert.equal(result.opsTotal, 1);
  const row = targetDb.prepare("SELECT value, n FROM c1_rehearsal_rows WHERE id = 'a'").get();
  assert.deepEqual([row.value, row.n], ['after', 1]);
  const cp = targetDb.prepare('SELECT applied_seq FROM c1_delta_progress WHERE id = 1').get();
  assert.equal(cp.applied_seq, 1);
  assert.ok(rest.calls().batches >= 2, 'initCheckpoint + one applyOp batch went over REST');
  targetDb.close();
});

test('C-3: the unbound case still refuses at the transport gate', async t => {
  const {source, handoff} = wiringFixture();
  const lockPath = tmpLock(t);
  const result = await runC1Cutover({handoff, source, target: null, session: null, lockPath,
    nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: false});
  assert.equal(result.status, 'refused:c1_cutover_transport_unbound');
  assert.deepEqual(result.gates, ['handoff']);
});

test('C-4: a guard failure over the REST transport fails the whole batch and leaves the checkpoint and the row untouched', async () => {
  const {basis, targetDb, handoff, prepareProof} = wiringFixture();
  const rest = makeRestFetch(targetDb, {
    // Flip the authority after the first applyOp batch (batch #1 is
    // initCheckpoint, #2 is the first op): the second op's guard-fire
    // must abort its whole batch.
    afterBatch: count => {
      if (count === 2) {
        targetDb.prepare("UPDATE platform_writer_authority SET phase = 'D1_ACTIVE', epoch = 2 WHERE singleton = 1").run();
      }
    },
  });
  const transport = makeTransport(rest);
  let frozenSource = changeRow(structuredClone(BASE_PROJECTION), 'a', 'after');
  frozenSource = changeRow(frozenSource, 'b', 'gone');
  await assert.rejects(
    runD1FinalDelta(deltaInput({transport, basis, prepareProof, handoff, frozenSource})),
    e => e.code === 'delta_target_not_frozen_or_wrong',
  );
  const cp = targetDb.prepare('SELECT applied_seq FROM c1_delta_progress WHERE id = 1').get();
  assert.equal(cp.applied_seq, 1);
  const rowB = targetDb.prepare("SELECT value FROM c1_rehearsal_rows WHERE id = 'b'").get();
  assert.equal(rowB.value, 'obsolete');
  const rowA = targetDb.prepare("SELECT value FROM c1_rehearsal_rows WHERE id = 'a'").get();
  assert.equal(rowA.value, 'after');
  targetDb.close();
});
