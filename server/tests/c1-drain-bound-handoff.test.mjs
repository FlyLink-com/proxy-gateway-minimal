// D1 C1 — drain gate tests: the C1 verifier enforces the detail signature (T07 #964).
//
// These tests cover requireC1Drain (the exact gate that guards
// prepare/activate in createDrainBoundC1Handoff) and the matching
// completeness checks in the collector: the record signature AND the
// detail signature must both verify with the collector key, and the
// detail must belong to this exact record (same collection event).
//
// All fixtures are synthetic. No production data, no real credential
// material, no network, no E4/D1 calls. The database is an in-memory
// SQLite handle with synthetic tables; every keypair is generated fresh
// per test run.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign as ed25519Sign} from 'node:crypto';
import {chmodSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';

import {SCHEDULER_JOBS} from '../services/platform/d1-stage2-freeze-drain.mjs';
import {encode} from '../services/platform/c1/c1-target-offline.mjs';
import {ensureWriterAuthority as ensureAgentWriterAuthority} from '../services/platform/c1-agent-writer-authority.mjs';
import {buildFreezeReceipt, readHighWaterMark} from '../services/platform/c1/writer-freeze-receipt.mjs';
import {createDrainBoundC1Handoff, requireC1Drain} from '../services/platform/c1/c1-drain-bound-handoff.mjs';
import {
  DRAIN_COLLECTOR_SCHEMA_VERSION,
  DRAIN_EVIDENCE_TYPE,
  collectDrainEvidence,
  createEd25519Signer,
  isDrainCollectorError,
  verifyDrainEvidenceCompleteness,
} from '../services/platform/c1/c1-drain-collector.mjs';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeClock() {
  let nowMs = Date.parse('2026-12-01T00:00:00.000Z');
  return {
    nowMs: () => nowMs,
    advance(ms) { nowMs += ms; },
    // Fake sleep: advances the clock, never waits.
    sleep: async (ms) => { nowMs += ms; },
  };
}

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE t_orders (id INTEGER PRIMARY KEY, updated_at TEXT);
           CREATE TABLE t_wallets (id INTEGER PRIMARY KEY, updated_at TEXT);
           INSERT INTO t_orders (id, updated_at) VALUES (1, '2026-12-01T00:00:00.000Z');
           INSERT INTO t_wallets (id, updated_at) VALUES (1, '2026-12-01T00:00:00.000Z'), (2, '2026-12-01T00:00:00.000Z');`);
  return db;
}

function makeBasis(clock, overrides = {}) {
  return {
    intent: 's2s-t07-drain-intent-001',
    source: 'agent-only-source',
    target: 'agent-only-target',
    scope: 'agent-only',
    version: 'c1-agent-drain-v1',
    snapshot: 's2s-t07-drain-snapshot-001',
    t1: SHA_A,
    manifest: SHA_B,
    frozenEpoch: 1,
    expiresAt: clock.nowMs() + 3600000,
    ...overrides,
  };
}

function makeKeys() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  return {publicKey, privateKey, sign: createEd25519Signer(privateKey)};
}

function allStoppedScheduler() {
  return Object.fromEntries(
    SCHEDULER_JOBS.map((job) => [job.id, {stopped: true, evidence: `observed stopped (${job.id})`}]),
  );
}

function quietInflight() {
  return {
    inFlightObservations: 0,
    inFlightDeltaSampleWrites: 0,
    inFlightCumulativeSampleWrites: 0,
    quiesced: true,
    writes: [],
  };
}

function collectDefaults({clock, keys, db, overrides = {}}) {
  return {
    basis: makeBasis(clock),
    db,
    getInFlightStatus: () => quietInflight(),
    readSchedulerStates: () => allStoppedScheduler(),
    readOutstandingJobs: () => [],
    readDrainScope: () => ({tables: ['t_orders', 't_wallets'], keyRanges: []}),
    readInventoryDigests: () => ({sourceInventory: SHA_A, nodeInventory: SHA_B}),
    sign: keys.sign,
    sleep: clock.sleep,
    hwmIntervalMs: 60000,
    inflightPollIntervalMs: 1000,
    inflightTimeoutMs: 600000,
    nowMs: clock.nowMs,
    ...overrides,
  };
}

function gateCall(evidence, clock, keys, basisOverrides = {}) {
  return requireC1Drain({
    evidence,
    basis: makeBasis(clock, basisOverrides),
    collectorKey: keys.publicKey,
    expectedDigest: evidence.digest,
    now: clock.nowMs(),
  });
}

// Two receipts from two different collection events: different
// snapshots (so the records differ) and a clock advance between them
// (so the event timestamps differ too).
async function collectTwoReceipts(clock, keys, db, basisOverrides = {}) {
  const first = await collectDrainEvidence(collectDefaults({clock, keys, db, overrides: {basis: makeBasis(clock, basisOverrides)}}));
  clock.advance(1000);
  const secondBasis = makeBasis(clock, {snapshot: 's2s-t07-drain-snapshot-002', ...basisOverrides});
  const second = await collectDrainEvidence(collectDefaults({
    clock, keys, db, overrides: {basis: secondBasis},
  }));
  return {first, second};
}

function spliceDetail(recordEvidence, detailEvidence) {
  const spliced = structuredClone(recordEvidence);
  spliced.detail = structuredClone(detailEvidence.detail);
  spliced.detailDigest = detailEvidence.detailDigest;
  spliced.detailSignature = detailEvidence.detailSignature;
  return spliced;
}

test('gate accepts a valid v2 receipt: record and detail signatures both verify, detail bound to the record', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    assert.equal(evidence.type, DRAIN_EVIDENCE_TYPE);
    assert.equal(evidence.schemaVersion, DRAIN_COLLECTOR_SCHEMA_VERSION);
    assert.equal(evidence.schemaVersion, 2);
    assert.equal(evidence.detail.recordDigest, evidence.digest);
    assert.equal(evidence.detail.collectedAt, evidence.record.capturedAt);
    assert.equal(evidence.detail.fencedReadAt, evidence.record.fencedReadAt);
    assert.deepEqual(verifyDrainEvidenceCompleteness(evidence, keys.publicKey), {valid: true, digest: evidence.digest});
    const digest = gateCall(evidence, clock, keys);
    assert.equal(digest, evidence.digest);
  } finally {
    db.close();
  }
});

test('a missing detail signature is refused fail-closed', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    const deleted = structuredClone(evidence);
    delete deleted.detailSignature;
    assert.throws(
      () => gateCall(deleted, clock, keys),
      (error) => error.code === 'c1_drain_detail_signature_missing',
    );
    const empty = structuredClone(evidence);
    empty.detailSignature = new Uint8Array(0);
    assert.throws(
      () => gateCall(empty, clock, keys),
      (error) => error.code === 'c1_drain_detail_signature_missing',
    );
  } finally {
    db.close();
  }
});

test('a detail signature from another key is refused', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const other = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    // Signed over the true detail bytes, but with a key the gate does
    // not trust: the digest still matches, the signature does not.
    const forged = structuredClone(evidence);
    forged.detailSignature = ed25519Sign(null, encode(evidence.detail), other.privateKey);
    assert.throws(
      () => gateCall(forged, clock, keys),
      (error) => error.code === 'c1_drain_detail_signature_invalid',
    );
    // And the completeness check agrees once the key is supplied.
    assert.throws(
      () => verifyDrainEvidenceCompleteness(forged, keys.publicKey),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_signature_invalid',
    );
  } finally {
    db.close();
  }
});

test('tampering with the detail after collection is refused', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    // The record signature still verifies — only the detail changed.
    const schedulerTampered = structuredClone(evidence);
    schedulerTampered.detail.scheduler.jobs[0].evidence = 'forged evidence';
    assert.throws(
      () => gateCall(schedulerTampered, clock, keys),
      (error) => error.code === 'c1_drain_detail_digest_mismatch',
    );
    const hwmTampered = structuredClone(evidence);
    hwmTampered.detail.hwm.observations[1].mark.tables[0].maxUpdatedAt = '2026-12-02T00:00:00.000Z';
    assert.throws(
      () => gateCall(hwmTampered, clock, keys),
      (error) => error.code === 'c1_drain_detail_digest_mismatch',
    );
    const jobTampered = structuredClone(evidence);
    jobTampered.detail.outstandingJobs.jobs.push({ref: 'forged-job', kind: 'purge', source: 'nowhere'});
    jobTampered.detail.outstandingJobs.count = 1;
    assert.throws(
      () => gateCall(jobTampered, clock, keys),
      (error) => error.code === 'c1_drain_detail_digest_mismatch',
    );
  } finally {
    db.close();
  }
});

test('a detail spliced in from another receipt is refused even though both signatures verify', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const {first, second} = await collectTwoReceipts(clock, keys, db);
    // Each receipt alone passes the gate — the splice is what fails.
    assert.equal(gateCall(first, clock, keys), first.digest);
    assert.equal(gateCall(second, clock, keys, {snapshot: 's2s-t07-drain-snapshot-002'}), second.digest);
    // Record A + detail B: B's own digest and signature verify, but
    // its recordDigest names B's record, not A's.
    const aRecordBDetail = spliceDetail(first, second);
    assert.throws(
      () => gateCall(aRecordBDetail, clock, keys),
      (error) => error.code === 'c1_drain_detail_binding_mismatch',
    );
    // And the other direction.
    const bRecordADetail = spliceDetail(second, first);
    assert.throws(
      () => gateCall(bRecordADetail, clock, keys, {snapshot: 's2s-t07-drain-snapshot-002'}),
      (error) => error.code === 'c1_drain_detail_binding_mismatch',
    );
  } finally {
    db.close();
  }
});

test('a legacy v1 receipt is refused with a version code and left unchanged — never re-signed', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    // Downgrade the fresh v2 receipt to the v1 shape: no recordDigest
    // binding, schemaVersion 1 — exactly what the previous collector
    // revision produced.
    const legacy = structuredClone(evidence);
    legacy.schemaVersion = 1;
    delete legacy.detail.recordDigest;
    const before = structuredClone(legacy);
    assert.throws(
      () => gateCall(legacy, clock, keys),
      (error) => error.code === 'c1_drain_evidence_version_unsupported',
    );
    // The refusal must not mutate or "repair" the receipt: no
    // re-signing, no rewritten fields, no added binding.
    assert.deepEqual(legacy, before);
    assert.equal(legacy.schemaVersion, 1);
    assert.equal(legacy.detail.recordDigest, undefined);
    assert.throws(
      () => verifyDrainEvidenceCompleteness(legacy),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_version_unsupported',
    );
    assert.deepEqual(legacy, before);
  } finally {
    db.close();
  }
});

test('a missing detail and a wrong detail digest are refused', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    const noDetail = structuredClone(evidence);
    delete noDetail.detail;
    assert.throws(
      () => gateCall(noDetail, clock, keys),
      (error) => error.code === 'c1_drain_detail_missing',
    );
    const badDigest = structuredClone(evidence);
    badDigest.detailDigest = SHA_B;
    assert.throws(
      () => gateCall(badDigest, clock, keys),
      (error) => error.code === 'c1_drain_detail_digest_mismatch',
    );
    const noDigest = structuredClone(evidence);
    delete noDigest.detailDigest;
    assert.throws(
      () => gateCall(noDigest, clock, keys),
      (error) => error.code === 'c1_drain_detail_digest_mismatch',
    );
  } finally {
    db.close();
  }
});

test('the completeness checker enforces the same binding and version', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const {first, second} = await collectTwoReceipts(clock, keys, db);
    const spliced = spliceDetail(first, second);
    assert.throws(
      () => verifyDrainEvidenceCompleteness(spliced, keys.publicKey),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_binding_mismatch',
    );
    // A detail whose binding fields were edited without re-signing is
    // caught by the digest first — the binding is the backstop for a
    // consistently re-signed splice, not a substitute for the digest.
    const rebound = structuredClone(first);
    rebound.detail.recordDigest = second.digest;
    assert.throws(
      () => verifyDrainEvidenceCompleteness(rebound, keys.publicKey),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_digest_mismatch',
    );
    // The valid v2 receipt still passes, with and without the key.
    assert.deepEqual(verifyDrainEvidenceCompleteness(first), {valid: true, digest: first.digest});
    assert.deepEqual(verifyDrainEvidenceCompleteness(first, keys.publicKey), {valid: true, digest: first.digest});
  } finally {
    db.close();
  }
});

test('the formal prepare path refuses a spliced receipt before the source signer runs', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const operator = makeKeys();
  const db = makeDb();
  const tmp = mkdtempSync(join(tmpdir(), 'c1-drain-gate-'));
  chmodSync(tmp, 0o700);
  try {
    // G2 check #1 (PR-5): the stage's V-5 callbacks read the real T1
    // receipt and the live source HWM. The receipt is built on the
    // same db with the frozen clock (so its timestamp is inside the
    // basis window) BEFORE the drain evidence is collected, because
    // the drain evidence binds the full basis: t1 must be the real
    // receipt digest and frozenEpoch 2 must be receipt epoch 1 + 1
    // (B4-F1). Building the receipt writes nothing, so it does not
    // move the HWM the drain collector observes.
    ensureAgentWriterAuthority(db);
    const stageBasis = {...makeBasis(clock), initialEpoch: 1, frozenEpoch: 2, t1: null};
    const freezeReceipt = buildFreezeReceipt(db, {
      snapshotId: stageBasis.snapshot,
      checkpointId: 's2s-t07-drain-checkpoint-001',
      outstandingJobs: [],
      now: () => new Date(clock.nowMs()),
    });
    stageBasis.t1 = freezeReceipt.receiptDigest;
    const {first, second} = await collectTwoReceipts(clock, keys, db, {t1: stageBasis.t1, frozenEpoch: 2});
    const spliced = spliceDetail(first, second);
    const pinned = {
      source: 'agent-only-source',
      target: 'agent-only-target',
      version: 'c1-agent-drain-v1',
      intent: 's2s-t07-drain-intent-001',
      scope: 'agent-only',
    };
    const target = {read: async () => ({}), apply: async () => {}};
    const buildStage = ({readDrain, lockName, onSign}) => createDrainBoundC1Handoff({
      openSource: () => ({
        signCurrent: (...args) => { onSign(...args); return {record: {}, signature: new Uint8Array(64)}; },
        coordinator: {switchToD1: () => ({})},
      }),
      readSwitchReports: () => ({}),
      readDrain,
      readFreezeReceipt: () => freezeReceipt,
      readSourceHighWaterMark: () => readHighWaterMark(db),
      collectorKey: keys.publicKey,
      expectedDrainDigest: first.digest,
      publicKey: operator.publicKey,
      pinned,
      target,
      // Construction requires the commit port to be fully configured
      // even though 'prepare' never touches it (createC1SignedStage
      // validates commitSource/readFinalDelta/finalTableScope together).
      // readFinalDelta is never called on the prepare path.
      finalTableScope: ['t_orders', 't_wallets'],
      readFinalDelta: async () => { throw new Error('readFinalDelta is not used on the prepare path'); },
      lockPath: join(tmp, lockName),
      now: clock.nowMs,
    });
    // Spliced receipt: the drain check fails inside signCurrent, so the
    // source signer is never reached.
    let splicedSignerCalls = 0;
    const splicedStage = buildStage({
      readDrain: () => spliced,
      lockName: 'lock-spliced',
      onSign: () => { splicedSignerCalls += 1; },
    });
    const refused = await splicedStage('prepare', stageBasis);
    assert.equal(splicedSignerCalls, 0);
    assert.deepEqual(refused, {status: 'stopped', code: 'c1_stage_source_unverified', trafficOpened: false});
    // Control: the same scaffolding with the valid receipt reaches the
    // source signer (which then fails on its own dummy receipt — the
    // point is the drain check passed and delegated).
    let validSignerCalls = 0;
    const validStage = buildStage({
      readDrain: () => first,
      lockName: 'lock-valid',
      onSign: () => { validSignerCalls += 1; },
    });
    const delegated = await validStage('prepare', stageBasis);
    assert.equal(validSignerCalls, 1);
    assert.equal(delegated.code, 'c1_stage_receipt_mismatch');
  } finally {
    db.close();
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('G2 T-08: a handoff without V-5 callbacks refuses construction (check #1 is not optional)', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const operator = makeKeys();
  const db = makeDb();
  const tmp = mkdtempSync(join(tmpdir(), 'c1-drain-gate-'));
  chmodSync(tmp, 0o700);
  try {
    const {first} = await collectTwoReceipts(clock, keys, db);
    // No readFreezeReceipt / readSourceHighWaterMark: construction
    // must fail closed rather than build a handoff whose prepare
    // would run without check #1.
    assert.throws(() => createDrainBoundC1Handoff({
      openSource: () => db,
      readSwitchReports: () => ({}),
      readDrain: () => first,
      collectorKey: keys.publicKey,
      expectedDrainDigest: first.digest,
      publicKey: operator.publicKey,
      pinned: {source: 'agent-only-source', target: 'agent-only-target', version: 'c1-agent-drain-v1', intent: 's2s-t07-drain-intent-001', scope: 'agent-only'},
      target: {read: async () => ({}), apply: async () => {}},
      finalTableScope: ['t_orders', 't_wallets'],
      readFinalDelta: async () => ({digest: 'f'.repeat(64), newRows: [], changedRows: [], removedRows: []}),
      lockPath: join(tmp, 'lock'),
      now: clock.nowMs,
    }), (error) => error.code === 'c1_drain_gate_unconfigured');
  } finally {
    db.close();
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('G2 check #1: a business write after T1 stops prepare before the source signer runs', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const operator = makeKeys();
  const db = makeDb();
  const tmp = mkdtempSync(join(tmpdir(), 'c1-drain-gate-'));
  chmodSync(tmp, 0o700);
  try {
    // Receipt first (see the formal-path test): the drain evidence
    // is bound to a basis whose t1 is this receipt's digest and whose
    // frozenEpoch is 2, so the only refusal cause below is the HWM drift.
    ensureAgentWriterAuthority(db);
    const stageBasis = {...makeBasis(clock), initialEpoch: 1, frozenEpoch: 2, t1: null};
    const freezeReceipt = buildFreezeReceipt(db, {
      snapshotId: stageBasis.snapshot,
      checkpointId: 's2s-t07-drain-checkpoint-001',
      outstandingJobs: [],
      now: () => new Date(clock.nowMs()),
    });
    stageBasis.t1 = freezeReceipt.receiptDigest;
    const {first} = await collectTwoReceipts(clock, keys, db, {t1: stageBasis.t1, frozenEpoch: 2});
    let signerCalls = 0;
    const stage = createDrainBoundC1Handoff({
      openSource: () => ({
        signCurrent: () => { signerCalls += 1; return {record: {}, signature: new Uint8Array(64)}; },
        coordinator: {switchToD1: () => ({})},
      }),
      readSwitchReports: () => ({}),
      readDrain: () => first,
      readFreezeReceipt: () => freezeReceipt,
      readSourceHighWaterMark: () => readHighWaterMark(db),
      collectorKey: keys.publicKey,
      expectedDrainDigest: first.digest,
      publicKey: operator.publicKey,
      pinned: {source: 'agent-only-source', target: 'agent-only-target', version: 'c1-agent-drain-v1', intent: 's2s-t07-drain-intent-001', scope: 'agent-only'},
      target: {read: async () => ({}), apply: async () => {}},
      finalTableScope: ['t_orders', 't_wallets'],
      readFinalDelta: async () => ({digest: 'f'.repeat(64), newRows: [], changedRows: [], removedRows: []}),
      lockPath: join(tmp, 'lock'),
      now: clock.nowMs,
    });
    // The drain evidence was collected against the frozen HWM. A
    // business write now moves the HWM: the drain check still passes
    // (it verifies the collected evidence, not the live db), but
    // check #1 re-reads the live HWM and refuses prepare before the
    // source signer runs. No basis row is written.
    db.prepare("INSERT INTO t_orders (id, updated_at) VALUES (9001, '2026-12-01T00:00:00.000Z')").run();
    const refused = await stage('prepare', stageBasis);
    assert.equal(signerCalls, 0);
    assert.deepEqual(refused, {status: 'stopped', code: 'c1_stage_source_unverified', trafficOpened: false});
    // signerCalls === 0 is the proof no basis row was written: the
    // scoped signCurrent (the only writer of c1_scoped_signed_basis)
    // was never reached.
  } finally {
    db.close();
    rmSync(tmp, {recursive: true, force: true});
  }
});
