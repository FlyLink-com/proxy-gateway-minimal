// G1 step 1 boundary tests (definition landed 2026-12-06; boundary
// settled by Muse, accepted by Yi):
//
//   - The production `afterCommit` callback is optional and defaults to
//     absent: no per-op production side effect is required. The checkpoint
//     advance happens inside the D1 batch and progress lands in the target
//     D1's `c1_delta_progress` table; neither goes through the callback.
//   - The operator's `commit` path works with no callback defined
//     anywhere (the factory takes no `afterCommit` option); the adapter
//     skips an absent callback (`if (afterCommit)`).
//
// These tests pin the boundary behaviour only. They are NOT a plan §8.4
// step 3 idempotency proof: with no side effects there is nothing to
// prove "exactly once" about. The wiring half of step 1 (operator
// `commit` calling `runD1FinalDelta`) is NOT covered here — it is blocked
// on G3 (O-3 written confirmation still missing) and `commit` still calls
// the injected `readFinalDelta`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createC1Operator} from '../services/platform/c1/c1-cutover-operator.mjs';
import {runD1FinalDelta} from '../services/platform/c1/c1-d1-data-delta-adapter.mjs';
import {digestProjection} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {encode} from '../services/platform/c1/c1-target-offline.mjs';

const digest = x => createHash('sha256').update(encode(x)).digest('hex');
const HEX64 = 'a'.repeat(64);

// --- Operator harness (same fake source/target shape as the E4
// receipt-adapter tests: `c1-e4-receipt-adapter.test.mjs`.) ---
const pinned = {source: 'bwh-synthetic', target: 'd1-synthetic', scope: 'agent-only', version: 'worker-fixture'};
const expiresAt = Date.parse('2026-11-29T04:15:00.000Z');
const now = () => Date.parse('2026-11-29T04:00:00.000Z');
const basis = {...pinned, intent: 'first', snapshot: 's2s-card9-offline', checkpoint: 's2s-checkpoint', initialEpoch: 1, frozenEpoch: 2, t1: 'b'.repeat(64), manifest: 'c'.repeat(64), delta: 'd'.repeat(64), verification: 'e'.repeat(64), expiresAt};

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
  let state = {phase: 'BWH_ACTIVE', epoch: 1, acceptedEpoch: 0, prepareProof: null, activationProof: null};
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
      state = {phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: digest(signed.record), activationProof: null};
      return {status: 'confirmed', writesAttempted: 1, ack: true};
    },
  };
}

// A final-delta reader returning a PASS-shaped five-segment evidence for
// this basis (mirrors `checkFinalDelta`'s requirements in
// `c1-final-delta-evidence.mjs`).
function passingFinalDelta() {
  const cutoff = '2026-11-29T04:00:00.000Z';
  const expected = {snapshotId: basis.snapshot, manifestDigest: basis.manifest, freezeDigest: basis.t1, cutoff, targetUuid: basis.target, workerVersion: basis.version, tableScope: ['t']};
  const journalDigest = HEX64;
  const receiptDigest = 'd'.repeat(64);
  return {
    expected,
    source: {...expected, phase: 'FROZEN', enumerationComplete: true, exportDigest: HEX64, journalDigest, journalHead: 1},
    replay: {...expected, completed: true, journalDigest, appliedSeq: 1, journalHead: 1, receiptDigest, completedAt: cutoff},
    target: {...expected, phase: 'FROZEN', appliedSeq: 1, replayReceiptDigest: receiptDigest, exportDigest: HEX64, observedAt: cutoff},
    comparison: {...expected, sourceExportDigest: HEX64, targetExportDigest: HEX64, verdict: 'PASS', unsanctioned: 0, tables: [{table: 't', match: true, rows: 1}]},
  };
}

test('G1 boundary: operator commit completes with no afterCommit callback defined anywhere', async () => {
  const source = fakeSource();
  const target = fakeTarget();
  const prepareProof = digest(source.signCurrent('prepare', basis).record);
  target.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof, activationProof: null});
  target.setApplyImpl(signed => {
    target.setState({phase: 'D1_ACTIVE', epoch: 3, acceptedEpoch: 0, prepareProof, activationProof: digest(signed.record)});
    return {status: 'confirmed', writesAttempted: 1, ack: true};
  });
  const op = createC1Operator({
    mode: 'local-rehearsal', source, target, pinned, now,
    withOperatorLock: fn => fn(),
    readFinalDelta: async () => passingFinalDelta(),
    diagnose: () => {},
  });
  // The factory takes no `afterCommit` option and nothing passes one:
  // the commit path must not need it.
  const result = await op.commit(basis, {handover: {receiptRef: 'g1-boundary-test'}});
  assert.deepEqual(result, {status: 'activated', trafficOpened: false});
  assert.equal(target.getState().phase, 'D1_ACTIVE');
  assert.equal(target.counts().applies, 1);
});

// --- Adapter harness: a fake adapter object (no D1, no SQLite). The
// run's projections are plain arrays; the fake advances the checkpoint
// inside `applyOp`, exactly like the real adapter's one-batch-per-op. ---
const MAP = [{name: 't', pk: ['id'], columns: ['v']}];
const DESTINATION = {snapshotId: 'e9-test', manifestDigest: HEX64, freezeDigest: 'c'.repeat(64), cutoff: '2026-12-05T12:00:00.000Z', targetUuid: 'e9-test-target', workerVersion: 'e9-test'};
const BASIS_INPUT = {frozenEpoch: 1, initialEpoch: 0, basisHash: 'b'.repeat(64), prepareProof: HEX64};
const BASELINE = [['t', [['["a"]', ['a', 1]], ['["b"]', ['b', 2]]]]];
const FINAL = [['t', [['["a"]', ['a', 1]], ['["c"]', ['c', 3]]]]];

function fakeAdapter() {
  let checkpoint = null;
  const appliedOps = [];
  let verifyCalls = 0;
  return {
    calls: () => ({verifyCalls, appliedOps: [...appliedOps], checkpoint: checkpoint ? {...checkpoint} : null}),
    now: () => new Date('2026-12-06T00:00:00.000Z'),
    async verifyTarget() { verifyCalls += 1; },
    async readCheckpoint() { return checkpoint ? {...checkpoint} : null; },
    async readProjection() { return BASELINE; },
    async initCheckpoint(plan) {
      // Mirrors the real adapter: returns the applied sequence (a number),
      // not the checkpoint row.
      checkpoint = {plan_id: plan, applied_seq: 0};
      return 0;
    },
    async applyOp(op, _tableDef, checkpointIn) {
      appliedOps.push(op);
      checkpoint = {plan_id: checkpointIn.plan_id, applied_seq: checkpointIn.applied_seq + 1};
      return {appliedSeq: checkpointIn.applied_seq + 1};
    },
    // Group apply: the fake's ops never form a multi-op group (single
    // table, no references), so per-member application is exact.
    async applyOpGroup(groupOps, _tableDefs, checkpointIn) {
      for (const op of groupOps) appliedOps.push(op);
      checkpoint = {plan_id: checkpointIn.plan_id, applied_seq: checkpointIn.applied_seq + groupOps.length};
      return {appliedSeq: checkpointIn.applied_seq + groupOps.length};
    },
    async readFinalProjection() {
      return {rows: FINAL, digest: digestProjection(FINAL)};
    },
  };
}

test('G1 boundary: runD1FinalDelta completes with afterCommit entirely absent', async () => {
  const adapter = fakeAdapter();
  const out = await runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION,
    baseline: BASELINE, frozenSource: FINAL, ...BASIS_INPUT,
  });
  assert.equal(out.completed, true);
  assert.equal(out.appliedSeq, 2);
  assert.equal(out.opsTotal, 2);
  assert.equal(out.verified, true);
  assert.equal(out.gate.verdict, 'PASS');
  assert.equal(adapter.calls().appliedOps.length, 2);
  assert.equal(adapter.calls().checkpoint.applied_seq, 2);
  assert.equal(adapter.calls().verifyCalls, 2);
});

test('G1 boundary: an explicit afterCommit of undefined is skipped the same way', async () => {
  const adapter = fakeAdapter();
  const out = await runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION,
    baseline: BASELINE, frozenSource: FINAL, ...BASIS_INPUT,
    afterCommit: undefined,
  });
  assert.equal(out.completed, true);
  assert.equal(out.appliedSeq, 2);
  assert.equal(out.gate.verdict, 'PASS');
});
