// D1 C1 — production drain collector tests (T07 (c)).
//
// All fixtures are synthetic. No production data, no real credential
// material, no network, no E4/D1 calls. The database is an in-memory
// SQLite handle with synthetic tables; the collector keypair is
// generated fresh per test run. The collector itself is read-only: the
// only writes in this file are the test's own fixture writes, made
// between the collector's two HWM observations to prove the collector
// records a moved HWM faithfully instead of judging it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign as ed25519Sign} from 'node:crypto';
import Database from 'better-sqlite3';

import {SCHEDULER_JOBS} from '../services/platform/d1-stage2-freeze-drain.mjs';
import {createDrainTracker} from '../services/platform/d1-card9-freeze-drain-coordinator.mjs';
import {requireC1Drain} from '../services/platform/c1/c1-drain-bound-handoff.mjs';
import {encode} from '../services/platform/c1/c1-target-offline.mjs';
import {readHighWaterMark} from '../services/platform/c1/writer-freeze-receipt.mjs';
import {
  DRAIN_COLLECTOR_RECORD_KIND,
  collectDrainEvidence,
  createEd25519Signer,
  drainEvidenceVerificationInputs,
  isDrainCollectorError,
  summarizeDrainEvidence,
  verifyDrainEvidenceCompleteness,
} from '../services/platform/c1/c1-drain-collector.mjs';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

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

function makeBasis(clock) {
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

// Scripted in-flight source: returns the next scripted read each call,
// then repeats the last one. Lets a test stage writes settling mid-poll.
function scriptedInflight(script) {
  let index = 0;
  return () => {
    const read = script[Math.min(index, script.length - 1)];
    index += 1;
    return structuredClone(read);
  };
}

function busyWrite(id, kind = 'business-write') {
  return {id, kind, state: 'inflight'};
}

test('happy path: empty drain collects a signed record the C1 verifier accepts', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    assert.equal(evidence.record.kind, DRAIN_COLLECTOR_RECORD_KIND);
    assert.equal(evidence.record.inflight, 0);
    assert.equal(evidence.record.completed, 0);
    assert.equal(evidence.record.stopped, 0);
    assert.equal(evidence.record.unresolved, 0);
    assert.equal(evidence.record.fencedReadAt <= evidence.record.capturedAt, true);
    assert.equal(evidence.detail.hwm.observations.length, 2);
    assert.equal(evidence.detail.hwm.observations[0].mark.totalRows, 3);
    assert.equal(evidence.detail.scheduler.totalJobs, SCHEDULER_JOBS.length);
    assert.equal(evidence.detail.scheduler.stoppedCount, SCHEDULER_JOBS.length);
    assert.deepEqual(verifyDrainEvidenceCompleteness(evidence), {valid: true, digest: evidence.digest});
    // Verifier side: the exact gate that guards prepare/activate.
    const digest = requireC1Drain({
      evidence,
      basis: makeBasis(clock),
      collectorKey: keys.publicKey,
      expectedDigest: evidence.digest,
      now: clock.nowMs(),
    });
    assert.equal(digest, evidence.digest);
    assert.match(evidence.summary, /in-flight items observed: 0/);
  } finally {
    db.close();
  }
});

test('in-flight writes are reported faithfully as they settle (completed + stopped)', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const script = [
      {...quietInflight(), inFlightObservations: 2, quiesced: false,
       writes: [busyWrite('w-1'), busyWrite('w-2')]},
      {...quietInflight(), inFlightObservations: 1, quiesced: false,
       writes: [{id: 'w-1', kind: 'business-write', state: 'completed'}, busyWrite('w-2')]},
      {...quietInflight(),
       writes: [{id: 'w-1', kind: 'business-write', state: 'completed'}, {id: 'w-2', kind: 'business-write', state: 'stopped'}]},
    ];
    const evidence = await collectDrainEvidence(collectDefaults({
      clock, keys, db,
      overrides: {getInFlightStatus: scriptedInflight(script), inflightTimeoutMs: 10000},
    }));
    assert.equal(evidence.record.inflight, 2);
    assert.equal(evidence.record.completed, 1);
    assert.equal(evidence.record.stopped, 1);
    assert.equal(evidence.record.unresolved, 0);
    assert.equal(evidence.detail.inflight.items.find((i) => i.id === 'w-1').disposition, 'completed');
    assert.equal(evidence.detail.inflight.items.find((i) => i.id === 'w-2').disposition, 'stopped');
    assert.equal(evidence.detail.inflight.reads.length, 3);
    const digest = requireC1Drain({
      evidence,
      basis: makeBasis(clock),
      collectorKey: keys.publicKey,
      expectedDigest: evidence.digest,
      now: clock.nowMs(),
    });
    assert.equal(digest, evidence.digest);
  } finally {
    db.close();
  }
});

test('busy drain at timeout is returned with unresolved > 0; the verifier refuses it', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const busy = () => ({
      ...quietInflight(), inFlightObservations: 1, quiesced: false, writes: [busyWrite('w-stuck')],
    });
    // The collector does NOT throw for an incomplete drain: it records it.
    const evidence = await collectDrainEvidence(collectDefaults({
      clock, keys, db,
      overrides: {getInFlightStatus: busy, inflightPollIntervalMs: 100, inflightTimeoutMs: 500},
    }));
    assert.equal(evidence.record.inflight, 1);
    assert.equal(evidence.record.unresolved, 1);
    assert.equal(evidence.detail.inflight.timedOut, true);
    assert.deepEqual(verifyDrainEvidenceCompleteness(evidence), {valid: true, digest: evidence.digest});
    // The verifier refuses: completed + stopped (0) != inflight (1).
    assert.throws(
      () => requireC1Drain({
        evidence,
        basis: makeBasis(clock),
        collectorKey: keys.publicKey,
        expectedDigest: evidence.digest,
        now: clock.nowMs(),
      }),
      (error) => error.code === 'c1_drain_incomplete',
    );
  } finally {
    db.close();
  }
});

test('a write landing between the two HWM observations is recorded, not judged', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    let hwmReads = 0;
    const evidence = await collectDrainEvidence(collectDefaults({
      clock, keys, db,
      overrides: {
        // The test's own fixture write between observations: the
        // collector must record the moved mark, not hide or judge it.
        readHighWaterMark: (handle) => {
          hwmReads += 1;
          if (hwmReads === 2) {
            handle.exec(`INSERT INTO t_orders (id, updated_at) VALUES (2, '2026-12-01T00:01:00.000Z')`);
          }
          return readHighWaterMark(handle);
        },
      },
    }));
    assert.equal(evidence.detail.hwm.observations[0].mark.totalRows, 3);
    assert.equal(evidence.detail.hwm.observations[1].mark.totalRows, 4);
    const inputs = drainEvidenceVerificationInputs(evidence);
    assert.equal(inputs.hwm.identical, false);
    assert.equal(inputs.hwm.firstTotalRows, 3);
    assert.equal(inputs.hwm.secondTotalRows, 4);
    // Completeness still holds: a moved HWM is complete evidence of an
    // unstable drain, and only the A2 verifier judges stability.
    assert.deepEqual(verifyDrainEvidenceCompleteness(evidence), {valid: true, digest: evidence.digest});
  } finally {
    db.close();
  }
});

test('a correctly signed drain detail without content digests is refused', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = structuredClone(await collectDrainEvidence(collectDefaults({clock, keys, db})));
    for (const {mark} of evidence.detail.hwm.observations) {
      delete mark.contentDefinition;
      for (const entry of mark.tables) delete entry.contentSha256;
    }
    const bytes = encode(evidence.detail);
    evidence.detailDigest = createHash('sha256').update(bytes).digest('hex');
    evidence.detailSignature = ed25519Sign(null, bytes, keys.privateKey);
    const invalidHwm = {code: 'c1_drain_collector_hwm_invalid'};
    assert.throws(() => verifyDrainEvidenceCompleteness(evidence, keys.publicKey), invalidHwm);
    assert.throws(() => requireC1Drain({
      evidence,
      basis: makeBasis(clock),
      collectorKey: keys.publicKey,
      expectedDigest: evidence.digest,
      now: clock.nowMs(),
    }), invalidHwm);
  } finally {
    db.close();
  }
});

test('missing scheduler state fails closed (never assumed stopped)', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const states = allStoppedScheduler();
    delete states['W-115'];
    await assert.rejects(
      () => collectDrainEvidence(collectDefaults({
        clock, keys, db,
        overrides: {readSchedulerStates: () => states},
      })),
      (error) => isDrainCollectorError(error)
        && error.code === 'c1_drain_collector_scheduler_incomplete'
        && /W-115/.test(error.message),
    );
  } finally {
    db.close();
  }
});

test('a running scheduler is recorded faithfully; V-4 input reports it, collector does not throw', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const states = allStoppedScheduler();
    states['W-115'] = {stopped: false, evidence: 'tick timer still armed, observed at collection'};
    const evidence = await collectDrainEvidence(collectDefaults({
      clock, keys, db,
      overrides: {readSchedulerStates: () => states},
    }));
    const inputs = drainEvidenceVerificationInputs(evidence);
    assert.equal(inputs.scheduler.allStopped, false);
    assert.deepEqual(inputs.scheduler.running, ['W-115']);
    assert.equal(inputs.scheduler.stoppedCount, SCHEDULER_JOBS.length - 1);
    assert.match(evidence.summary, /still running: W-115/);
  } finally {
    db.close();
  }
});

test('missing in-flight item list is refused, not read as zero', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const countersOnly = () => ({
      inFlightObservations: 0,
      inFlightDeltaSampleWrites: 0,
      inFlightCumulativeSampleWrites: 0,
      quiesced: true,
    });
    await assert.rejects(
      () => collectDrainEvidence(collectDefaults({
        clock, keys, db,
        overrides: {getInFlightStatus: countersOnly},
      })),
      (error) => isDrainCollectorError(error)
        && error.code === 'c1_drain_collector_inflight_inventory_missing',
    );
  } finally {
    db.close();
  }
});

test('missing inventory digests, scope, outstanding-job source, and signer all fail closed', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const cases = [
      ['inventory digests', {readInventoryDigests: () => ({sourceInventory: SHA_A})}, 'c1_drain_collector_inventory_invalid'],
      ['empty scope', {readDrainScope: () => ({tables: [], keyRanges: []})}, 'c1_drain_collector_scope_invalid'],
      ['outstanding job without source', {readOutstandingJobs: () => [{ref: 'job-1', kind: 'purge'}]}, 'c1_drain_collector_outstanding_jobs_invalid'],
      ['no signer', {sign: undefined}, 'c1_drain_collector_source_missing'],
      ['expired basis', {basis: {...makeBasis(clock), expiresAt: clock.nowMs() - 1}}, 'c1_drain_collector_basis_invalid'],
      ['wrong scope', {basis: {...makeBasis(clock), scope: 'shared'}}, 'c1_drain_collector_basis_invalid'],
    ];
    for (const [label, overrides, code] of cases) {
      await assert.rejects(
        () => collectDrainEvidence(collectDefaults({clock, keys, db, overrides})),
        (error) => isDrainCollectorError(error) && error.code === code,
        label,
      );
    }
  } finally {
    db.close();
  }
});

test('outstanding jobs are caller-asserted with a checkable source; empty asserts none', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const jobs = [{ref: 'purge-42', kind: 'lead-purge-cli', source: 'scripts/platform-lead-retention.mjs run ledger entry purge-42'}];
    const evidence = await collectDrainEvidence(collectDefaults({
      clock, keys, db,
      overrides: {readOutstandingJobs: () => jobs},
    }));
    assert.equal(evidence.detail.outstandingJobs.count, 1);
    assert.deepEqual(evidence.detail.outstandingJobs.jobs, jobs);
    assert.equal(evidence.detail.outstandingJobs.assertedEmpty, false);
    const empty = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    assert.equal(empty.detail.outstandingJobs.assertedEmpty, true);
  } finally {
    db.close();
  }
});

test('completeness check catches tampered evidence (missing HWM, count drift, bad digest)', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    const missingHwm = structuredClone(evidence);
    missingHwm.detail.hwm.observations.pop();
    assert.throws(
      () => verifyDrainEvidenceCompleteness(missingHwm),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_incomplete',
    );
    const drifted = structuredClone(evidence);
    drifted.record.completed = 1;
    assert.throws(
      () => verifyDrainEvidenceCompleteness(drifted),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_counts_mismatch',
    );
    const badDigest = structuredClone(evidence);
    badDigest.digest = SHA_C;
    assert.throws(
      () => verifyDrainEvidenceCompleteness(badDigest),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_digest_mismatch',
    );
    // A forged signature fails the C1 verifier even with a right digest.
    const forged = structuredClone(evidence);
    forged.signature = ed25519Sign(null, Buffer.from('forged'), keys.privateKey);
    assert.throws(
      () => requireC1Drain({
        evidence: forged,
        basis: makeBasis(clock),
        collectorKey: keys.publicKey,
        expectedDigest: forged.digest,
        now: clock.nowMs(),
      }),
      (error) => error.code === 'c1_drain_signature_invalid',
    );
  } finally {
    db.close();
  }
});

test('shared drain tracker consumes the same facts the collector observed', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    // Drained case: the tracker, fed the collector's facts, asserts drained.
    const drained = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    const tracker = createDrainTracker({timeoutMs: 60000, now: () => new Date(clock.nowMs())});
    for (const item of drained.detail.inflight.items) tracker.registerWrite(item.id);
    tracker.markSchedulerQuiesced();
    for (const observation of drained.detail.hwm.observations) {
      tracker.recordHwmObservation(observation.mark);
    }
    assert.equal(tracker.assertDrained().drained, true);

    // Busy case: the same facts leave the tracker refusing.
    const busy = await collectDrainEvidence(collectDefaults({
      clock, keys, db,
      overrides: {
        getInFlightStatus: () => ({
          ...quietInflight(), inFlightObservations: 1, quiesced: false, writes: [busyWrite('w-stuck')],
        }),
        inflightPollIntervalMs: 100,
        inflightTimeoutMs: 500,
      },
    }));
    const tracker2 = createDrainTracker({timeoutMs: 60000, now: () => new Date(clock.nowMs())});
    for (const item of busy.detail.inflight.items) tracker2.registerWrite(item.id);
    tracker2.markSchedulerQuiesced();
    for (const observation of busy.detail.hwm.observations) {
      tracker2.recordHwmObservation(observation.mark);
    }
    assert.throws(
      () => tracker2.assertDrained(),
      (error) => error.code === 'freeze_drain_pending',
    );
  } finally {
    db.close();
  }
});

test('summary states facts only and never claims a verdict', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    const summary = summarizeDrainEvidence(evidence);
    assert.match(summary, /drain scope: tables t_orders, t_wallets/);
    assert.match(summary, /scheduler states observed: 11\/11 stopped/);
    assert.match(summary, /high-water-mark observations identical: yes/);
    assert.doesNotMatch(summary, /\bPASS\b|\bFAIL\b|\bdrained\b/i);
  } finally {
    db.close();
  }
});

test('hwmIntervalMs below the 60 s A2 interval is refused, including 0', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    for (const interval of [0, 1, 59999]) {
      await assert.rejects(
        () => collectDrainEvidence(collectDefaults({
          clock, keys, db,
          overrides: {hwmIntervalMs: interval},
        })),
        (error) => isDrainCollectorError(error)
          && error.code === 'c1_drain_collector_config_invalid',
        `hwmIntervalMs ${interval} must be refused`,
      );
    }
  } finally {
    db.close();
  }
});

test('a write first seen already terminal enters the signed counts', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const script = [
      {...quietInflight(), inFlightObservations: 1, quiesced: false,
       writes: [{id: 'w-early', kind: 'business-write', state: 'completed'}, busyWrite('w-2')]},
      {...quietInflight(),
       writes: [{id: 'w-early', kind: 'business-write', state: 'completed'}, {id: 'w-2', kind: 'business-write', state: 'completed'}]},
    ];
    const evidence = await collectDrainEvidence(collectDefaults({
      clock, keys, db,
      overrides: {getInFlightStatus: scriptedInflight(script), inflightTimeoutMs: 10000},
    }));
    // w-early settled during the window but was never observed in
    // flight: it still counts — otherwise the verifier's arithmetic
    // would not see work that completed mid-window.
    assert.equal(evidence.record.inflight, 2);
    assert.equal(evidence.record.completed, 2);
    assert.equal(evidence.record.unresolved, 0);
    assert.deepEqual(
      evidence.detail.inflight.terminalAtFirstSight.map((item) => item.id),
      ['w-early'],
    );
    assert.deepEqual(verifyDrainEvidenceCompleteness(evidence), {valid: true, digest: evidence.digest});
    const digest = requireC1Drain({
      evidence,
      basis: makeBasis(clock),
      collectorKey: keys.publicKey,
      expectedDigest: evidence.digest,
      now: clock.nowMs(),
    });
    assert.equal(digest, evidence.digest);
  } finally {
    db.close();
  }
});

test('tampering with the detail fails completeness; the detail signature verifies with the collector key', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const evidence = await collectDrainEvidence(collectDefaults({clock, keys, db}));
    assert.equal(typeof evidence.detailDigest, 'string');
    assert.match(evidence.detailDigest, /^[0-9a-f]{64}$/);
    assert.equal(evidence.detailSignature instanceof Uint8Array, true);
    assert.equal(evidence.detailSignature.length, 64);
    // Untampered evidence passes, with and without the key.
    assert.deepEqual(verifyDrainEvidenceCompleteness(evidence), {valid: true, digest: evidence.digest});
    assert.deepEqual(verifyDrainEvidenceCompleteness(evidence, keys.publicKey), {valid: true, digest: evidence.digest});
    // A scheduler evidence string changed after collection: the record
    // signature still verifies, but the detail digest no longer matches.
    // (Flipping a stopped flag is caught even earlier, by the scheduler
    // summary check — the digest is the backstop for changes that pass
    // every structural check.)
    const flipped = structuredClone(evidence);
    flipped.detail.scheduler.jobs[0].evidence = 'forged evidence';
    assert.throws(
      () => verifyDrainEvidenceCompleteness(flipped),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_digest_mismatch',
    );
    // A HWM mark edited after collection: same failure.
    const moved = structuredClone(evidence);
    moved.detail.hwm.observations[1].mark.tables[0].maxUpdatedAt = '2026-12-02T00:00:00.000Z';
    assert.throws(
      () => verifyDrainEvidenceCompleteness(moved),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_digest_mismatch',
    );
    // A forged detail signature fails once the key is supplied.
    const forged = structuredClone(evidence);
    forged.detailSignature = ed25519Sign(null, Buffer.from('forged detail'), keys.privateKey);
    assert.throws(
      () => verifyDrainEvidenceCompleteness(forged, keys.publicKey),
      (error) => isDrainCollectorError(error) && error.code === 'c1_drain_collector_signature_invalid',
    );
  } finally {
    db.close();
  }
});
