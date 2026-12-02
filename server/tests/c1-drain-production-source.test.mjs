// D1 C1 — production drain source adapter tests (T07 (c)).
//
// All fixtures are synthetic. The adapter is tested against fake live
// sources shaped exactly like the production ones: traffic-accounting
// getInFlightStatus() returns counters only (no writes list), and the
// coordinator drain tracker exposes pending writes/callbacks through
// status(). No production data, no real credential material, no
// network, no E4/D1 calls. The database is an in-memory SQLite handle
// with synthetic tables; the collector keypair is generated fresh per
// test run.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import Database from 'better-sqlite3';

import {SCHEDULER_JOBS} from '../services/platform/d1-stage2-freeze-drain.mjs';
import {requireC1Drain} from '../services/platform/c1/c1-drain-bound-handoff.mjs';
import {
  collectDrainEvidence,
  createEd25519Signer,
  drainEvidenceVerificationInputs,
  isDrainCollectorError,
} from '../services/platform/c1/c1-drain-collector.mjs';
import {
  createProductionDrainSource,
  isDrainProductionSourceError,
} from '../services/platform/c1/c1-drain-production-source.mjs';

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

function makeSchedulerEvidence() {
  const evidence = {};
  const jobs = {};
  for (const job of SCHEDULER_JOBS) {
    evidence[job.id] = true;
    jobs[job.id] = {created: true, evidence: `observed stopped (${job.id})`, at: '2026-12-01T00:00:00.000Z'};
  }
  return {evidence, jobs};
}

// Fake traffic-accounting: counters only, exactly like production
// (server/services/platform/traffic-accounting.mjs getInFlightStatus).
function makeTrafficAccounting() {
  let observations = 0;
  let delta = 0;
  let cumulative = 0;
  return {
    set({observations: o = 0, delta: d = 0, cumulative: c = 0} = {}) {
      observations = o;
      delta = d;
      cumulative = c;
    },
    getInFlightStatus() {
      return Object.freeze({
        inFlightObservations: observations,
        inFlightDeltaSampleWrites: delta,
        inFlightCumulativeSampleWrites: cumulative,
        quiesced: observations === 0 && delta === 0 && cumulative === 0,
      });
    },
  };
}

// Fake coordinator drain tracker: pending writes/callbacks through
// status(), settled items leave the pending set — the shape the real
// createDrainTracker returns.
function makeDrainTracker() {
  const writes = new Map();
  const callbacks = new Map();
  const pending = (map) => [...map.entries()].filter(([, settled]) => !settled).map(([id]) => id);
  return {
    registerWrite(id) { writes.set(id, false); },
    registerCallback(id) { callbacks.set(id, false); },
    settleWrite(id) { writes.set(id, true); },
    settleCallback(id) { callbacks.set(id, true); },
    status() {
      return {
        inflightWrites: pending(writes),
        inflightCallbacks: pending(callbacks),
        schedulerQuiesced: false,
        hwmObservations: 0,
        hwmStable: false,
        elapsedMs: 0,
        timeoutMs: 600000,
        timedOut: false,
        drained: false,
      };
    },
  };
}

function makeSource({clock, keys, db, overrides = {}}) {
  const traffic = makeTrafficAccounting();
  const tracker = makeDrainTracker();
  const {evidence, jobs} = makeSchedulerEvidence();
  return {
    traffic,
    tracker,
    source: createProductionDrainSource({
      db,
      trafficAccounting: traffic,
      drainTracker: tracker,
      schedulerEvidence: evidence,
      schedulerJobs: jobs,
      sign: keys.sign,
      sleep: clock.sleep,
      nowMs: clock.nowMs,
      ...overrides,
    }),
  };
}

function collectWith(source, {clock, keys, db}) {
  return collectDrainEvidence({
    basis: makeBasis(clock),
    ...source,
    readDrainScope: () => ({tables: ['t_orders', 't_wallets'], keyRanges: []}),
    readOutstandingJobs: () => [],
    readInventoryDigests: () => ({sourceInventory: SHA_A, nodeInventory: SHA_B}),
    hwmIntervalMs: 60000,
    inflightPollIntervalMs: 1000,
    inflightTimeoutMs: 600000,
  });
}

test('adapter: quiet live sources collect a signed record the C1 verifier accepts', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const {source} = makeSource({clock, keys, db});
    const evidence = await collectWith(source, {clock, keys, db});
    assert.equal(evidence.record.inflight, 0);
    assert.equal(evidence.record.completed, 0);
    assert.equal(evidence.record.unresolved, 0);
    assert.equal(evidence.detail.scheduler.stoppedCount, SCHEDULER_JOBS.length);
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

test('adapter: tracker pending writes become in-flight items; settled items are reported completed once', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const {traffic, tracker, source} = makeSource({clock, keys, db});
    tracker.registerWrite('w-1');
    tracker.registerCallback('cb-1');
    traffic.set({observations: 2});
    const first = source.getInFlightStatus();
    assert.equal(first.inFlightObservations, 2);
    assert.equal(first.quiesced, false);
    assert.deepEqual(
      first.writes.map((w) => [w.id, w.kind, w.state]),
      [['w-1', 'write', 'inflight'], ['cb-1', 'callback', 'inflight']],
    );
    // Both settle: the next read reports them completed, exactly once.
    tracker.settleWrite('w-1');
    tracker.settleCallback('cb-1');
    traffic.set({observations: 0});
    const second = source.getInFlightStatus();
    assert.deepEqual(
      second.writes.map((w) => [w.id, w.kind, w.state]),
      [['w-1', 'write', 'completed'], ['cb-1', 'callback', 'completed']],
    );
    const third = source.getInFlightStatus();
    assert.deepEqual(third.writes, []);
    // End to end: a write that settles during the poll is counted as
    // completed, and the verifier accepts the record.
    const traffic2 = makeTrafficAccounting();
    const trackerBase = makeDrainTracker();
    trackerBase.registerWrite('w-2');
    let statusCalls = 0;
    const scriptedTracker = {
      ...trackerBase,
      status() {
        statusCalls += 1;
        if (statusCalls === 2) trackerBase.settleWrite('w-2');
        return trackerBase.status();
      },
    };
    const {evidence: schedulerEvidence2, jobs: schedulerJobs2} = makeSchedulerEvidence();
    const source2 = createProductionDrainSource({
      db,
      trafficAccounting: traffic2,
      drainTracker: scriptedTracker,
      schedulerEvidence: schedulerEvidence2,
      schedulerJobs: schedulerJobs2,
      sign: keys.sign,
      sleep: clock.sleep,
      nowMs: clock.nowMs,
    });
    const evidence = await collectWith(source2, {clock, keys, db});
    assert.equal(evidence.record.inflight, 1);
    assert.equal(evidence.record.completed, 1);
    assert.equal(evidence.record.unresolved, 0);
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

test('adapter: a running scheduler job is recorded from the executor evidence', async () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const {evidence: schedulerEvidence, jobs} = makeSchedulerEvidence();
    schedulerEvidence['W-115'] = false;
    const source = createProductionDrainSource({
      db,
      trafficAccounting: makeTrafficAccounting(),
      drainTracker: makeDrainTracker(),
      schedulerEvidence,
      schedulerJobs: jobs,
      sign: keys.sign,
      sleep: clock.sleep,
      nowMs: clock.nowMs,
    });
    const collected = await collectWith(source, {clock, keys, db});
    const inputs = drainEvidenceVerificationInputs(collected);
    assert.equal(inputs.scheduler.allStopped, false);
    assert.deepEqual(inputs.scheduler.running, ['W-115']);
  } finally {
    db.close();
  }
});

test('adapter: a missing live source fails closed at construction', () => {
  const clock = makeClock();
  const keys = makeKeys();
  const db = makeDb();
  try {
    const traffic = makeTrafficAccounting();
    const tracker = makeDrainTracker();
    const {evidence, jobs} = makeSchedulerEvidence();
    const base = {
      db,
      trafficAccounting: traffic,
      drainTracker: tracker,
      schedulerEvidence: evidence,
      schedulerJobs: jobs,
      sign: keys.sign,
    };
    const cases = [
      ['no traffic accounting', {...base, trafficAccounting: undefined}, 'c1_drain_production_source_missing'],
      ['no drain tracker', {...base, drainTracker: undefined}, 'c1_drain_production_source_missing'],
      ['no database handle', {...base, db: undefined}, 'c1_drain_production_source_missing'],
      ['no signer', {...base, sign: undefined}, 'c1_drain_production_source_missing'],
      ['scheduler evidence missing a job', {...base, schedulerEvidence: {...evidence, 'W-115': undefined}}, 'c1_drain_production_source_scheduler_incomplete'],
      ['scheduler job receipt missing evidence', {...base, schedulerJobs: {...jobs, 'W-115': {created: true, evidence: ''}}}, 'c1_drain_production_source_scheduler_incomplete'],
    ];
    for (const [label, options, code] of cases) {
      assert.throws(
        () => createProductionDrainSource(options),
        (error) => isDrainProductionSourceError(error) && error.code === code,
        label,
      );
    }
    // A missing live source is a construction failure, not a collector error.
    assert.throws(
      () => createProductionDrainSource({...base, trafficAccounting: undefined}),
      (error) => isDrainProductionSourceError(error) && !isDrainCollectorError(error),
    );
  } finally {
    db.close();
  }
});
