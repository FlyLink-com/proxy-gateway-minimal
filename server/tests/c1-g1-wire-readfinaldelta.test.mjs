// G1 step 1 wiring tests (landed 2026-12-06; G3 closed by Yi 2026-12-06 —
// the four O-3 fields are supplied by the handover channel):
//
//   - The operator's `commit` passes the four O-3 fields
//     (frozenEpoch, initialEpoch, basisHash, prepareProof) to the
//     injected `readFinalDelta` together with the basis (plan §9.1).
//   - `createD1ReadFinalDelta` (adapter module) backs that injection
//     with `runD1FinalDelta` and returns the five-segment delta; a
//     missing or malformed field stops with `delta_missing_basis_input`.
//   - A run that stops at MAX_OPS is resumed inside the factory until
//     complete — never silently truncated.
//   - The signed stage's `commit` branch passes the same four fields.
//
// These tests pin the wiring behaviour only. They are NOT a plan §8.4
// step 3 idempotency proof: with no side effects there is nothing to
// prove "exactly once" about (steps 2-4 converged on "no side effects").
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {createC1Operator} from '../services/platform/c1/c1-cutover-operator.mjs';
import {createC1SignedStage} from '../services/platform/c1/c1-async-signed-stage.mjs';
import {runD1FinalDelta, createD1ReadFinalDelta} from '../services/platform/c1/c1-d1-data-delta-adapter.mjs';
import {digestProjection} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {checkFinalDelta} from '../services/platform/c1/c1-final-delta-evidence.mjs';
import {encode, checkSignedTargetReceipt} from '../services/platform/c1/c1-target-offline.mjs';

const digest = x => createHash('sha256').update(encode(x)).digest('hex');
const HEX64 = 'a'.repeat(64);

// --- Shared fixtures (same shapes as the E4 receipt-adapter tests and
// the G1 boundary tests). ---
const pinned = {source: 'bwh-synthetic', target: 'd1-synthetic', scope: 'agent-only', version: 'worker-fixture'};
const expiresAt = Date.parse('2026-11-29T04:15:00.000Z');
const now = () => Date.parse('2026-11-29T04:00:00.000Z');
const basis = {...pinned, intent: 'first', snapshot: 's2s-card9-offline', checkpoint: 's2s-checkpoint', initialEpoch: 1, frozenEpoch: 2, t1: 'b'.repeat(64), manifest: 'c'.repeat(64), delta: 'd'.repeat(64), verification: 'e'.repeat(64), expiresAt};
const CUTOFF = '2026-11-29T04:00:00.000Z';
const DESTINATION = {snapshotId: basis.snapshot, manifestDigest: basis.manifest, freezeDigest: basis.t1, cutoff: CUTOFF, targetUuid: basis.target, workerVersion: basis.version};
const MAP = [{name: 't', pk: ['id'], columns: ['v']}];
const BASELINE = [['t', [['["a"]', ['a', 1]], ['["b"]', ['b', 2]]]]];
const FINAL = [['t', [['["a"]', ['a', 1]], ['["c"]', ['c', 3]]]]];

function fakeSource({phase = 'FROZEN', epoch = 2, switchToD1 = () => {}} = {}) {
  return {
    coordinator: {switchToD1},
    state: () => ({phase, epoch}),
    signCurrent: (kind, b) => ({
      record: {
        kind, intent: b.intent, source: b.source, target: b.target, scope: b.scope, version: b.version,
        snapshot: b.snapshot, checkpoint: b.checkpoint, t1: b.t1, manifest: b.manifest, delta: b.delta,
        verification: b.verification, frozenEpoch: b.frozenEpoch, initialEpoch: b.initialEpoch, expiresAt: b.expiresAt,
        sourceEpoch: kind === 'prepare' ? b.frozenEpoch : b.frozenEpoch + 1,
        sourcePhase: kind === 'prepare' ? 'FROZEN' : 'D1_ACTIVE',
        sourceProof: kind === 'prepare' ? b.t1 : 'f'.repeat(64),
      },
      signature: Buffer.alloc(64),
    }),
  };
}

function fakeTarget() {
  let state = {phase: 'BWH_ACTIVE', epoch: 1, acceptedEpoch: 0, prepareProof: null, activationProof: null, eventCount: 0};
  let reads = 0, applies = 0;
  let readImpl = null, applyImpl = null;
  const readback = intent => ({...state, target: pinned.target, version: pinned.version, intent, verified: true});
  return {
    counts: () => ({reads, applies}),
    setState: s => { state = s; },
    getState: () => state,
    setReadImpl: f => { readImpl = f; },
    setApplyImpl: f => { applyImpl = f; },
    async read(intent) {
      reads += 1;
      if (readImpl) return readImpl(intent, readback(intent), reads);
      return readback(intent);
    },
    async apply(signed) {
      applies += 1;
      if (applyImpl) return applyImpl(signed);
      state = {phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: digest(signed.record), activationProof: null, eventCount: 1};
      return {status: 'confirmed', writesAttempted: 1, ack: true};
    },
  };
}

// A final-delta reader returning a PASS-shaped five-segment evidence for
// this basis (mirrors `checkFinalDelta`'s requirements).
function passingFinalDelta() {
  const expected = {snapshotId: basis.snapshot, manifestDigest: basis.manifest, freezeDigest: basis.t1, cutoff: CUTOFF, targetUuid: basis.target, workerVersion: basis.version, tableScope: ['t']};
  const journalDigest = HEX64;
  const receiptDigest = 'd'.repeat(64);
  return {
    expected,
    source: {...expected, phase: 'FROZEN', enumerationComplete: true, exportDigest: HEX64, journalDigest, journalHead: 1},
    replay: {...expected, completed: true, journalDigest, appliedSeq: 1, journalHead: 1, receiptDigest, completedAt: CUTOFF},
    target: {...expected, phase: 'FROZEN', appliedSeq: 1, replayReceiptDigest: receiptDigest, exportDigest: HEX64, observedAt: CUTOFF},
    comparison: {...expected, sourceExportDigest: HEX64, targetExportDigest: HEX64, verdict: 'PASS', unsanctioned: 0, tables: [{table: 't', match: true, rows: 1}]},
  };
}

// --- Stateful fake adapter (no D1, no SQLite). Tracks the target rows
// so a resume re-reads the post-op projection, exactly like the real
// adapter's one-batch-per-op. ---
function fakeAdapter() {
  let checkpoint = null;
  const rows = new Map(BASELINE[0][1].map(([k, v]) => [k, [...v]]));
  let verifyCalls = 0;
  const received = [];
  const projection = () => [['t', [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]];
  return {
    calls: () => ({verifyCalls, checkpoint: checkpoint ? {...checkpoint} : null, received: [...received]}),
    now: () => new Date('2026-12-06T00:00:00.000Z'),
    async verifyTarget(destination, basisIn) { verifyCalls += 1; received.push({destination: {...destination}, basis: {...basisIn}}); },
    async readCheckpoint() { return checkpoint ? {...checkpoint} : null; },
    async readProjection() { return projection(); },
    async initCheckpoint(plan) {
      checkpoint = {plan_id: plan, applied_seq: 0};
      return 0;
    },
    async applyOp(op, _tableDef, checkpointIn) {
      if (op.after === null) rows.delete(op.key); else rows.set(op.key, [...op.after]);
      checkpoint = {plan_id: checkpointIn.plan_id, applied_seq: checkpointIn.applied_seq + 1};
      return {appliedSeq: checkpointIn.applied_seq + 1};
    },
    // Group apply: the fake's ops never form a multi-op group (single
    // table, no references), so per-member application is exact.
    async applyOpGroup(groupOps, _tableDefs, checkpointIn) {
      for (const op of groupOps) {
        if (op.after === null) rows.delete(op.key); else rows.set(op.key, [...op.after]);
      }
      checkpoint = {plan_id: checkpointIn.plan_id, applied_seq: checkpointIn.applied_seq + groupOps.length};
      return {appliedSeq: checkpointIn.applied_seq + groupOps.length};
    },
    async readFinalProjection() {
      const rowsOut = projection();
      return {rows: rowsOut, digest: digestProjection(rowsOut)};
    },
  };
}

function fourFields() {
  const source = fakeSource();
  const prepare = source.signCurrent('prepare', basis).record;
  return {
    frozenEpoch: basis.frozenEpoch,
    initialEpoch: basis.initialEpoch,
    basisHash: digest(basis),
    prepareProof: digest({...prepare, kind: 'prepare', sourcePhase: 'FROZEN', sourceEpoch: basis.frozenEpoch, sourceProof: basis.t1}),
  };
}

test('G1 wiring: basisHash and prepareProof equal what the receipt path stores', async () => {
  // Real receipt path, real Ed25519 signature: the prepare event row's
  // `basis` and `proof` columns must equal the operator's formulas.
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const source = fakeSource();
  const {record} = source.signCurrent('prepare', basis);
  const signature = sign(null, encode(record), privateKey);
  const {proof, basis: storedBasis, previous} = checkSignedTargetReceipt(record, signature, {
    publicKey, pinned: {...pinned, intent: basis.intent},
  });
  assert.equal(storedBasis, digest(basis));
  assert.equal(proof, digest(record));
  assert.equal(proof, fourFields().prepareProof);
  assert.equal(previous, basis.initialEpoch);
});

test('G1 wiring: operator commit passes the four O-3 fields to readFinalDelta', async () => {
  const source = fakeSource();
  const target = fakeTarget();
  const prepare = source.signCurrent('prepare', basis).record;
  const prepareProof = digest(prepare);
  target.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof, activationProof: null, eventCount: 1});
  target.setApplyImpl(signed => {
    target.setState({phase: 'D1_ACTIVE', epoch: 3, acceptedEpoch: 0, prepareProof, activationProof: digest(signed.record), eventCount: 2});
    return {status: 'confirmed', writesAttempted: 1, ack: true};
  });
  let seen = null;
  const op = createC1Operator({
    mode: 'local-rehearsal', source, target, pinned, now,
    withOperatorLock: fn => fn(),
    readFinalDelta: async (b, fields) => { seen = {basis: b, fields}; return passingFinalDelta(); },
    diagnose: () => {},
  });
  const result = await op.commit(basis, {handover: {receiptRef: 'g1-wire-test'}});
  assert.deepEqual(result, {status: 'activated', trafficOpened: false});
  assert.equal(seen.basis, basis);
  assert.deepEqual(seen.fields, {
    frozenEpoch: basis.frozenEpoch,
    initialEpoch: basis.initialEpoch,
    basisHash: digest(basis),
    prepareProof,
  });
});

test('G1 wiring: factory returns the five-segment delta through the real runD1FinalDelta', async () => {
  const adapter = fakeAdapter();
  const readFinalDelta = createD1ReadFinalDelta({
    destination: DESTINATION, map: MAP, baseline: BASELINE, frozenSource: FINAL, adapter,
  });
  const delta = await readFinalDelta(basis, fourFields());
  assert.equal(checkFinalDelta(delta).verdict, 'PASS');
  assert.equal(delta.expected.snapshotId, basis.snapshot);
  assert.equal(delta.expected.freezeDigest, basis.t1);
  assert.equal(delta.expected.manifestDigest, basis.manifest);
  assert.equal(delta.expected.targetUuid, basis.target);
  assert.equal(delta.expected.workerVersion, basis.version);
  assert.equal(delta.comparison.verdict, 'PASS');
  assert.equal(adapter.calls().verifyCalls, 2);
  assert.equal(adapter.calls().received[0].basis.basisHash, digest(basis));
  assert.equal(adapter.calls().received[0].basis.prepareProof, fourFields().prepareProof);
});

test('G1 wiring: a missing or malformed O-3 field stops with delta_missing_basis_input', async () => {
  const fields = fourFields();
  for (const missing of ['frozenEpoch', 'initialEpoch', 'basisHash', 'prepareProof']) {
    const adapter = fakeAdapter();
    const readFinalDelta = createD1ReadFinalDelta({
      destination: DESTINATION, map: MAP, baseline: BASELINE, frozenSource: FINAL, adapter,
    });
    const bad = {...fields, [missing]: undefined};
    await assert.rejects(() => readFinalDelta(basis, bad), e => e.code === 'delta_missing_basis_input');
    assert.equal(adapter.calls().verifyCalls, 0);
  }
  const adapter = fakeAdapter();
  const readFinalDelta = createD1ReadFinalDelta({
    destination: DESTINATION, map: MAP, baseline: BASELINE, frozenSource: FINAL, adapter,
  });
  await assert.rejects(
    () => readFinalDelta(basis, {...fields, basisHash: 'not-hex'}),
    e => e.code === 'delta_missing_basis_input',
  );
  await assert.rejects(
    () => readFinalDelta(basis),
    e => e.code === 'delta_missing_basis_input',
  );
});

test('G1 wiring: factory resumes past MAX_OPS until complete, never truncates', async () => {
  const adapter = fakeAdapter();
  const readFinalDelta = createD1ReadFinalDelta({
    destination: DESTINATION, map: MAP, baseline: BASELINE, frozenSource: FINAL, adapter, maxOps: 1,
  });
  const delta = await readFinalDelta(basis, fourFields());
  assert.equal(checkFinalDelta(delta).verdict, 'PASS');
  assert.equal(delta.target.appliedSeq, 2);
  // Two invocations of runD1FinalDelta: setup verify + outcome verify on
  // the second, setup verify only on the first (incomplete, no outcome).
  assert.equal(adapter.calls().verifyCalls, 3);
  assert.equal(adapter.calls().checkpoint.applied_seq, 2);
});

test('G1 wiring: operator commit through the factory activates, with no afterCommit anywhere', async () => {
  const source = fakeSource();
  const target = fakeTarget();
  const prepare = source.signCurrent('prepare', basis).record;
  const prepareProof = digest(prepare);
  target.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof, activationProof: null, eventCount: 1});
  target.setApplyImpl(signed => {
    target.setState({phase: 'D1_ACTIVE', epoch: 3, acceptedEpoch: 0, prepareProof, activationProof: digest(signed.record), eventCount: 2});
    return {status: 'confirmed', writesAttempted: 1, ack: true};
  });
  const adapter = fakeAdapter();
  const readFinalDelta = createD1ReadFinalDelta({
    destination: DESTINATION, map: MAP, baseline: BASELINE, frozenSource: FINAL, adapter,
  });
  const op = createC1Operator({
    mode: 'local-rehearsal', source, target, pinned, now,
    withOperatorLock: fn => fn(),
    readFinalDelta,
    diagnose: () => {},
  });
  const result = await op.commit(basis, {handover: {receiptRef: 'g1-wire-e2e'}});
  assert.deepEqual(result, {status: 'activated', trafficOpened: false});
  assert.equal(target.getState().phase, 'D1_ACTIVE');
  assert.equal(adapter.calls().verifyCalls, 2);
});

test('G1 wiring: signed stage commit passes the same four O-3 fields', async () => {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const source = fakeSource();
  const target = fakeTarget();
  const prepareExpected = digest({...basis, kind: 'prepare', sourceEpoch: basis.frozenEpoch, sourcePhase: 'FROZEN', sourceProof: basis.t1});
  target.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: prepareExpected, activationProof: null, eventCount: 1});
  target.setApplyImpl(signed => {
    target.setState({phase: 'D1_ACTIVE', epoch: 3, acceptedEpoch: 0, prepareProof: prepareExpected, activationProof: digest(signed.record), eventCount: 2});
    return {status: 'confirmed', writesAttempted: 1, ack: true};
  });
  let seenFields = null;
  const stage = createC1SignedStage({
    pinned: {...pinned, intent: basis.intent},
    publicKey,
    signFromSource: async (kind, b) => {
      const {record} = fakeSource().signCurrent(kind, b);
      return {record, signature: sign(null, encode(record), privateKey)};
    },
    target,
    withHostLock: fn => fn(),
    // The stage requires the coordinator receipt to equal the activate
    // record's sourceProof ('f' * 64 in this fixture).
    commitSource: async () => ({coordinatorReceipt: {receiptDigest: 'f'.repeat(64)}}),
    readFinalDelta: async (b, fields) => { seenFields = fields; return passingFinalDelta(); },
    finalTableScope: ['t'],
    now,
  });
  const result = await stage('commit', basis);
  assert.deepEqual(result, {status: 'confirmed', trafficOpened: false});
  assert.deepEqual(seenFields, {
    frozenEpoch: basis.frozenEpoch,
    initialEpoch: basis.initialEpoch,
    basisHash: digest(basis),
    prepareProof: prepareExpected,
  });
});
