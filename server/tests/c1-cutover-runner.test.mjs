// BWH one-shot cutover runner tests (design §11, R-1–R-12).
//
// Only the wiring and the fail-closed behaviour are proven here, with
// injected fakes: a missing input stops the run, a failed preflight gate
// stops the run, and the happy path reaches the factory call and the
// operator's `commit`. The target D1 is an in-memory better-sqlite3
// database seeded with the REAL D-5 state tables (same shape as the E9
// adapter tests); no network, no real D1, no token, no production state.
//
// The `basis` hash comparison (`verifyTarget` step 4) is NOT checked by
// the runner's read-side gate — `target.read()` does not return `basis` —
// it is checked inside `commit` by the real adapter; the happy path below
// proves it end to end (a wrong stored basis would fail `verifyTarget`
// and return `stop_final_delta` instead of `activated`).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, rmSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {createD1ProjectionDigest} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {encode} from '../services/platform/c1/c1-target-offline.mjs';
import {runC1Cutover, CUTOVER_HANDOFF_VERSION} from '../services/platform/c1/c1-cutover-runner.mjs';
import {CHECKPOINT_TABLE} from '../services/platform/c1/c1-d1-delta-apply.mjs';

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

// D1-shaped shim: query + atomic batch (same shape as the E9 adapter tests).
function makeShim(db) {
  const query = sqliteQuery(db);
  let queries = 0, batches = 0;
  const batch = async statements => {
    batches += 1;
    const run = db.transaction(() => statements.map(({sql, params}) => ({changes: db.prepare(sql).run(...(params ?? [])).changes})));
    return run();
  };
  const countingQuery = async (sql, params = []) => { queries += 1; return query(sql, params); };
  return {query: countingQuery, batch, calls: () => ({queries, batches})};
}

function seedDataTables(db, rows, multi) {
  db.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER CHECK (n >= 0));
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  const r = db.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  for (const row of rows) r.run(...row);
  const m = db.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  for (const row of multi) m.run(...row);
}

// The baseline projection, computed once: the handoff's `baseline` and
// `frozenSource` are the same projection (an empty delta, 0 ops).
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

// Fake operator `source`: phase-gated `signCurrent` (mirrors the scoped
// signer: prepare signs while FROZEN, activate only after the switch),
// `switchToD1` flips to D1_ACTIVE. The prepare record's `sourceProof` is
// `t1`, exactly like the E4 test fake — so `digest(prepare.record)` equals
// the operator's `prepareDigest` recomputation.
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

// Scriptable fake receipt target: `read` returns the current state with
// `verified: true`; the default `apply` flips to D1_ACTIVE on an activate
// receipt and sets `activationProof` to the record digest.
function fakeTarget(prepareProof) {
  let phase = 'FROZEN', epoch = 1, reads = 0, applies = 0;
  let readImpl = null, applyImpl = null, activationProof = null;
  const target = {
    counts: () => ({reads, applies}),
    setReadImpl: fn => { readImpl = fn; },
    setApplyImpl: fn => { applyImpl = fn; },
    setState: (p, e) => { phase = p; epoch = e; },
    readback(intent) {
      return {target: PINNED.target, version: PINNED.version, intent, authority: 'BWH', phase, epoch,
        acceptedEpoch: 0, eventCount: 1, prepareProof, activationProof, abortProof: null, verified: true};
    },
    async read(intent) {
      reads += 1;
      if (readImpl) return readImpl(intent, target.readback(intent));
      return target.readback(intent);
    },
    async apply(signed) {
      applies += 1;
      if (applyImpl) return applyImpl(signed);
      if (signed?.record?.kind === 'activate') {
        phase = 'D1_ACTIVE'; epoch = 2;
        activationProof = digest(signed.record);
        return {status: 'confirmed', writesAttempted: 1, ack: true, readback: target.readback(signed.record.intent)};
      }
      return {status: 'confirmed', writesAttempted: 1, ack: true};
    },
  };
  return target;
}

// Counting target/session for the refusal tests: the readback is a valid
// FROZEN state, so a gate that reaches it passes; the counters prove which
// gates were (not) reached.
function countingTarget() {
  let reads = 0, applies = 0;
  const base = {target: PINNED.target, version: PINNED.version, intent: INTENT, authority: 'BWH',
    phase: 'FROZEN', epoch: 1, acceptedEpoch: 0, eventCount: 1, prepareProof: 'a'.repeat(64),
    activationProof: null, abortProof: null, verified: true};
  return {
    calls: () => ({reads, applies}),
    setReadback: patch => { Object.assign(base, patch); },
    async read() { reads += 1; return {...base}; },
    async apply() { applies += 1; return {status: 'confirmed', writesAttempted: 1, ack: true}; },
  };
}
function countingSession() {
  let queries = 0, batches = 0;
  return {calls: () => ({queries, batches}),
    query: async () => { queries += 1; return []; },
    batch: async () => { batches += 1; return []; }};
}

function tmpLock(t) {
  const directory = mkdtempSync(join(tmpdir(), 'c1-runner-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return join(directory, 'cutover.lock');
}

// Full happy-path fixture: the fake source + the fake target + the seeded
// session DB agree on the same basis digests, so the real adapter's
// `verifyTarget` passes inside `commit`. `wrapSource` (optional) wraps the
// source before any record is signed, so the digests stay consistent.
function happyFixture({wrapSource} = {}) {
  const basis = makeBasis();
  let source = fakeSource();
  if (wrapSource) source = wrapSource(source);
  const prepareRecord = source.signCurrent('prepare', basis).record;
  const prepareProof = digest({...prepareRecord, kind: 'prepare', sourcePhase: 'FROZEN', sourceEpoch: basis.frozenEpoch, sourceProof: basis.t1});
  const targetDb = new DB(':memory:');
  seedTargetDb(targetDb, {basisDigest: digest(basis), prepareProof});
  const session = makeShim(targetDb);
  const target = fakeTarget(prepareProof);
  return {basis, source, target, session, targetDb, handoff: makeHandoff({basis})};
}

test('R-1: a handoff missing basis / destination / map / handover.receiptRef stops before any call', async t => {
  const lockPath = tmpLock(t);
  const variants = [];
  const noBasis = makeHandoff(); delete noBasis.basis; variants.push(noBasis);
  const noDest = makeHandoff(); delete noDest.destination; variants.push(noDest);
  const noMap = makeHandoff(); delete noMap.map; variants.push(noMap);
  const noRef = makeHandoff(); delete noRef.handover.receiptRef; variants.push(noRef);
  for (const handoff of variants) {
    const target = countingTarget();
    const session = countingSession();
    const result = await runC1Cutover({handoff, source: fakeSource(), target, session, lockPath,
      nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
    assert.equal(result.status, 'refused:c1_cutover_handoff_invalid');
    assert.equal(result.report, null);
    assert.equal(result.record.outcome, 'refused:c1_cutover_handoff_invalid');
    assert.deepEqual(target.calls(), {reads: 0, applies: 0});
    assert.deepEqual(session.calls(), {queries: 0, batches: 0});
    assert.equal(existsSync(lockPath), false);
  }
});

test('R-2: an epoch inversion, a destination/basis mismatch, or a report-digest mismatch stops the run', async t => {
  const lockPath = tmpLock(t);
  const inverted = makeHandoff({basis: makeBasis({initialEpoch: 1})});
  const badDest = makeHandoff(); badDest.destination.freezeDigest = 'a'.repeat(64);
  const badReport = makeHandoff(); badReport.reports.deltaReport.reportDigest = 'a'.repeat(64);
  for (const handoff of [inverted, badDest, badReport]) {
    const target = countingTarget();
    const session = countingSession();
    const result = await runC1Cutover({handoff, source: fakeSource(), target, session, lockPath,
      nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
    assert.equal(result.status, 'refused:c1_cutover_handoff_invalid');
    assert.deepEqual(target.calls(), {reads: 0, applies: 0});
    assert.equal(existsSync(lockPath), false);
  }
});

test('R-3: an expired window stops the run', async t => {
  const lockPath = tmpLock(t);
  const target = countingTarget();
  const session = countingSession();
  const result = await runC1Cutover({handoff: makeHandoff(), source: fakeSource(), target, session, lockPath,
    nowMs: () => EXPIRES, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
  assert.equal(result.status, 'refused:c1_cutover_handoff_invalid');
  assert.deepEqual(target.calls(), {reads: 0, applies: 0});
  assert.equal(existsSync(lockPath), false);
});

test('R-4: a missing target or session stops with c1_cutover_transport_unbound', async t => {
  const lockPath = tmpLock(t);
  const noTarget = await runC1Cutover({handoff: makeHandoff(), source: fakeSource(), target: null,
    session: countingSession(), lockPath, nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
  assert.equal(noTarget.status, 'refused:c1_cutover_transport_unbound');
  assert.equal(existsSync(lockPath), false);
  const noSession = await runC1Cutover({handoff: makeHandoff(), source: fakeSource(), target: countingTarget(),
    session: null, lockPath, nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
  assert.equal(noSession.status, 'refused:c1_cutover_transport_unbound');
  assert.equal(existsSync(lockPath), false);
  const noSource = await runC1Cutover({handoff: makeHandoff(), source: null, target: countingTarget(),
    session: countingSession(), lockPath, nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
  assert.equal(noSource.status, 'refused:c1_cutover_source_unbound');
  assert.equal(existsSync(lockPath), false);
});

test('R-5: a held lock stops the run and the lock is not removed', async t => {
  const lockPath = tmpLock(t);
  mkdirSync(lockPath);
  const target = countingTarget();
  const session = countingSession();
  const result = await runC1Cutover({handoff: makeHandoff(), source: fakeSource(), target, session, lockPath,
    nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
  assert.equal(result.status, 'refused:c1_lock_held');
  assert.equal(existsSync(lockPath), true);
  assert.deepEqual(target.calls(), {reads: 0, applies: 0});
  assert.deepEqual(session.calls(), {queries: 0, batches: 0});
});

test('R-6: a source that is not FROZEN stops the run before the target is read', async t => {
  const lockPath = tmpLock(t);
  const source = fakeSource();
  source.setState('BWH_ACTIVE', 0);
  const target = countingTarget();
  const session = countingSession();
  const result = await runC1Cutover({handoff: makeHandoff(), source, target, session, lockPath,
    nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
  assert.equal(result.status, 'refused:c1_cutover_source_not_frozen');
  assert.deepEqual(target.calls(), {reads: 0, applies: 0});
  assert.equal(existsSync(lockPath), false);
});

test('R-7: a wrong target readback (epoch / eventCount / malformed proof) stops the run', async t => {
  const lockPath = tmpLock(t);
  const variants = [
    {epoch: 2},
    {eventCount: 2},
    {prepareProof: null},
  ];
  for (const patch of variants) {
    const target = countingTarget();
    target.setReadback(patch);
    const session = countingSession();
    const result = await runC1Cutover({handoff: makeHandoff(), source: fakeSource(), target, session, lockPath,
      nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
    assert.equal(result.status, 'refused:c1_cutover_target_not_frozen_or_wrong');
    assert.equal(target.calls().applies, 0);
    assert.deepEqual(session.calls(), {queries: 0, batches: 0});
    assert.equal(existsSync(lockPath), false);
  }
});

test('R-8: the happy path reaches the factory, calls commit once, releases the lock, and records the run', async t => {
  const lockPath = tmpLock(t);
  const events = [];
  const {source, target, session, targetDb, handoff} = happyFixture();
  try {
    const result = await runC1Cutover({handoff, source, target, session, lockPath,
      nowMs: () => NOW_MS, diagnose: e => events.push(e), pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
    assert.equal(result.status, 'activated');
    assert.equal(result.report.status, 'activated');
    assert.equal(result.report.trafficOpened, false);
    assert.equal(source.counts().switches, 1);
    assert.equal(target.counts().applies, 1);
    // The factory ran: the adapter read the target (S1) and initialised
    // the checkpoint row.
    assert.ok(session.calls().queries > 0);
    assert.equal(targetDb.prepare(`SELECT applied_seq FROM ${CHECKPOINT_TABLE} WHERE id = 1`).get().applied_seq, 0);
    // The bound handover carries the final-delta proof suffix.
    assert.ok(source.lastSwitchArgs().handover.receiptRef.startsWith('fixture-receipt-ref#final-delta-sha256:'));
    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(result.gates, ['handoff', 'transport', 'lock', 'window', 'source', 'target']);
    assert.equal(result.record.version, 'c1-cutover-run/1');
    assert.equal(result.record.receiptProof, null);
    assert.equal(result.record.signedKind, 'activate');
    assert.equal(result.record.outcome, 'activated');
    assert.equal(result.record.pid, 12345);
    assert.equal(result.record.handoffSha256, 'f'.repeat(64));
    assert.equal(result.record.executor, 'test-executor');
    assert.equal(result.record.approvalRecord, 'test-approval-1');
    assert.deepEqual(result.record.report, result.report);
  } finally {
    targetDb.close();
  }
});

test('R-9: a stop_unknown report retains the lock', async t => {
  const lockPath = tmpLock(t);
  const {source, session, handoff} = happyFixture();
  const target = countingTarget();
  let reads = 0;
  // The gate-6 read passes; the commit-time read throws, so the operator
  // reports stop_unknown before the factory is reached.
  const realRead = target.read.bind(target);
  target.read = async intent => { reads += 1; if (reads > 1) throw new Error('target read failed after the gate'); return realRead(intent); };
  const result = await runC1Cutover({handoff, source, target, session, lockPath,
    nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
  try {
    assert.equal(result.status, 'stop_unknown');
    assert.equal(result.report.status, 'stop_unknown');
    assert.equal(result.report.retainLock, true);
    assert.equal(existsSync(lockPath), true);
    assert.equal(source.counts().switches, 0);
    assert.deepEqual(session.calls(), {queries: 0, batches: 0});
    assert.equal(result.record.outcome, 'stop_unknown');
  } finally {
    rmSync(lockPath, {recursive: true, force: true});
  }
});

test('R-10: a stop_target_mismatch report releases the lock and never retries', async t => {
  const lockPath = tmpLock(t);
  const {source, target, session, targetDb, handoff} = happyFixture();
  try {
    target.setApplyImpl(() => ({status: 'historical', writesAttempted: 0, ack: false}));
    const result = await runC1Cutover({handoff, source, target, session, lockPath,
      nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
    assert.equal(result.status, 'stop_target_mismatch');
    assert.equal(existsSync(lockPath), false);
    // No retry: one switch, one apply, one record.
    assert.equal(source.counts().switches, 1);
    assert.equal(target.counts().applies, 1);
    assert.equal(result.record.outcome, 'stop_target_mismatch');
    assert.ok(session.calls().queries > 0);
  } finally {
    targetDb.close();
  }
});

test('R-11: without confirmation the run is a dry run: no lock, no commit, no record', async t => {
  const lockPath = tmpLock(t);
  const target = countingTarget();
  const session = countingSession();
  const source = fakeSource();
  const result = await runC1Cutover({handoff: makeHandoff(), source, target, session, lockPath,
    nowMs: () => NOW_MS, pid: 12345, handoffSha256: 'f'.repeat(64)});
  assert.equal(result.status, 'dry-run');
  assert.equal(result.report, null);
  assert.equal(result.record, null);
  assert.deepEqual(result.gates, ['handoff', 'transport', 'lock', 'window', 'source', 'target']);
  assert.deepEqual(target.calls(), {reads: 1, applies: 0});
  assert.deepEqual(session.calls(), {queries: 0, batches: 0});
  assert.equal(source.counts().switches, 0);
  assert.equal(existsSync(lockPath), false);
});

test('R-12: diagnose events and the run record carry no signature, token, or receipt text', async t => {
  const lockPath = tmpLock(t);
  const events = [];
  // Marker strings planted where a leak could come from: the signed
  // record (via a wrapped source — the fixture computes the digests from
  // the wrapped records, so the run still passes) and the target readback
  // (extra field).
  const MARKER_SIGNATURE = 'MARKER-SIGNATURE-7f3a9c';
  const MARKER_TOKEN = 'MARKER-TOKEN-7f3a9c';
  const wrapSource = source => ({...source,
    signCurrent: (kind, b) => {
      const signed = source.signCurrent(kind, b);
      return {record: {...signed.record, markerNote: MARKER_SIGNATURE}, signature: signed.signature};
    }});
  const {source, target, session, targetDb, handoff} = happyFixture({wrapSource});
  const realReadback = target.readback.bind(target);
  target.readback = intent => ({...realReadback(intent), debugToken: MARKER_TOKEN});
  try {
    const result = await runC1Cutover({handoff, source, target, session, lockPath,
      nowMs: () => NOW_MS, diagnose: e => events.push(e), pid: 12345, handoffSha256: 'f'.repeat(64), confirm: true});
    assert.equal(result.status, 'activated');
    const leaked = JSON.stringify(events) + JSON.stringify(result.record);
    assert.equal(leaked.includes(MARKER_SIGNATURE), false);
    assert.equal(leaked.includes(MARKER_TOKEN), false);
    assert.equal(leaked.includes('fixture-receipt-ref'), false);
  } finally {
    targetDb.close();
  }
});
