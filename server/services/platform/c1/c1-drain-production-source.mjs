// D1 C1 — production data source adapter for the drain collector (T07 (c)).
//
// The collector itself takes every production input as an injected
// parameter and holds no production wiring. This adapter is the wiring:
// it builds the collector's inputs from the live production objects
// that exist today — the traffic-accounting service, the coordinator
// drain tracker, the freeze executor's scheduler evidence, and the
// control-database handle — and fails closed when a required live
// source is absent, instead of letting the caller invent one.
//
// What the adapter binds (and what it does not):
//   * In-flight counters: read live from trafficAccounting.getInFlightStatus()
//     (inFlightObservations / inFlightDeltaSampleWrites /
//     inFlightCumulativeSampleWrites / quiesced). The production service
//     returns counters only — no per-item list — so the counters alone
//     can never name what is in flight.
//   * In-flight item inventory: read live from drainTracker.status()
//     (pending writes and callbacks). Items the tracker settles during
//     the poll window are reported once as completed: the tracker
//     settles an item only when its work finished, and it does not
//     distinguish completed from stopped, so settled items are reported
//     completed. Without this seen-set, a settling item would vanish
//     between polls and the collector would record it as unresolved.
//     Work that completed before the first poll is invisible here; it
//     is visible only through the HWM comparison (A2), not the counts.
//   * Scheduler states: derived from the freeze executor's scheduler
//     evidence (schedulerEvidence booleans + schedulerJobs receipts).
//     A job missing from either fails the collection.
//   * HWM: read from the live db handle with readHighWaterMark
//     (Agent-only HWM, excludes both authority tables).
//   * NOT wired here (freeze context, supplied by the production caller
//     at collection time): the drain basis, the drain scope, the
//     outstanding-jobs list, and the inventory digests — exactly as the
//     freeze executor receives them for buildWriteLockReceipt.
//   * The adapter never signs, never writes the business database, and
//     never stops a scheduler. Create one adapter per collection run:
//     its seen-set is per-run state.

import {SCHEDULER_JOBS} from '../d1-stage2-freeze-drain.mjs';
import {readHighWaterMark as readAgentHighWaterMark} from './writer-freeze-receipt.mjs';

export class DrainProductionSourceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DrainProductionSourceError';
    this.code = code;
  }
}

export function isDrainProductionSourceError(error) {
  return error instanceof DrainProductionSourceError;
}

function fail(code, message) {
  throw new DrainProductionSourceError(code, message);
}

export function createProductionDrainSource({
  db,
  trafficAccounting,
  drainTracker,
  schedulerEvidence,
  schedulerJobs,
  sign,
  readHighWaterMark = readAgentHighWaterMark,
  sleep,
  nowMs,
} = {}) {
  if (!db || typeof db.prepare !== 'function') {
    fail('c1_drain_production_source_missing', 'production drain source requires the control-database handle (db.prepare)');
  }
  if (!trafficAccounting || typeof trafficAccounting.getInFlightStatus !== 'function') {
    fail('c1_drain_production_source_missing', 'production drain source requires the live traffic-accounting service (getInFlightStatus)');
  }
  if (!drainTracker || typeof drainTracker.status !== 'function') {
    fail('c1_drain_production_source_missing', 'production drain source requires the live coordinator drain tracker (status)');
  }
  if (typeof sign !== 'function') {
    fail('c1_drain_production_source_missing', 'production drain source requires a signer (the collector key holder signs)');
  }
  if (typeof readHighWaterMark !== 'function') {
    fail('c1_drain_production_source_missing', 'production drain source requires a high-water-mark reader');
  }
  if (!schedulerEvidence || typeof schedulerEvidence !== 'object' || Array.isArray(schedulerEvidence)) {
    fail('c1_drain_production_source_missing', 'production drain source requires the freeze executor scheduler evidence map');
  }
  if (!schedulerJobs || typeof schedulerJobs !== 'object' || Array.isArray(schedulerJobs)) {
    fail('c1_drain_production_source_missing', 'production drain source requires the freeze executor scheduler job receipts');
  }
  // Fail fast: every known scheduler job must have evidence before any
  // collection starts, not halfway through it.
  for (const job of SCHEDULER_JOBS) {
    if (typeof schedulerEvidence[job.id] !== 'boolean') {
      fail('c1_drain_production_source_scheduler_incomplete', `scheduler evidence is missing for job ${job.id} (${job.name})`);
    }
    const receipt = schedulerJobs[job.id];
    if (!receipt || typeof receipt.evidence !== 'string' || receipt.evidence.length === 0) {
      fail('c1_drain_production_source_scheduler_incomplete', `scheduler job receipt is missing evidence for job ${job.id} (${job.name})`);
    }
  }

  // Items observed in flight, by id. A settled item leaves the
  // tracker's pending set; the adapter reports it once as completed
  // (see header) instead of letting it vanish between polls.
  const seen = new Map();

  function getInFlightStatus() {
    const counters = trafficAccounting.getInFlightStatus();
    if (!counters || typeof counters !== 'object' || Array.isArray(counters)) {
      fail('c1_drain_production_source_inflight_invalid', 'traffic-accounting getInFlightStatus must return an object');
    }
    for (const field of ['inFlightObservations', 'inFlightDeltaSampleWrites', 'inFlightCumulativeSampleWrites']) {
      if (!Number.isSafeInteger(counters[field]) || counters[field] < 0) {
        fail('c1_drain_production_source_inflight_invalid', `traffic-accounting getInFlightStatus.${field} must be a non-negative integer`);
      }
    }
    if (typeof counters.quiesced !== 'boolean') {
      fail('c1_drain_production_source_inflight_invalid', 'traffic-accounting getInFlightStatus.quiesced must be a boolean');
    }
    const trackerStatus = drainTracker.status();
    if (!trackerStatus || typeof trackerStatus !== 'object'
      || !Array.isArray(trackerStatus.inflightWrites) || !Array.isArray(trackerStatus.inflightCallbacks)) {
      fail('c1_drain_production_source_inflight_invalid', 'drain tracker status must list inflightWrites and inflightCallbacks arrays');
    }
    const pending = new Map();
    for (const id of trackerStatus.inflightWrites) {
      if (typeof id !== 'string' || id.length === 0) {
        fail('c1_drain_production_source_inflight_invalid', 'drain tracker inflight write id must be a non-empty string');
      }
      pending.set(id, 'write');
    }
    for (const id of trackerStatus.inflightCallbacks) {
      if (typeof id !== 'string' || id.length === 0) {
        fail('c1_drain_production_source_inflight_invalid', 'drain tracker inflight callback id must be a non-empty string');
      }
      pending.set(id, 'callback');
    }
    const writes = [];
    for (const [id, kind] of pending) {
      seen.set(id, kind);
      writes.push({id, kind, state: 'inflight'});
    }
    for (const [id, kind] of seen) {
      if (!pending.has(id)) {
        writes.push({id, kind, state: 'completed'});
        seen.delete(id);
      }
    }
    return {
      inFlightObservations: counters.inFlightObservations,
      inFlightDeltaSampleWrites: counters.inFlightDeltaSampleWrites,
      inFlightCumulativeSampleWrites: counters.inFlightCumulativeSampleWrites,
      quiesced: counters.quiesced,
      writes,
    };
  }

  function readSchedulerStates() {
    const states = {};
    for (const job of SCHEDULER_JOBS) {
      states[job.id] = {
        stopped: schedulerEvidence[job.id] === true,
        evidence: schedulerJobs[job.id].evidence,
      };
    }
    return states;
  }

  const source = {
    db,
    getInFlightStatus,
    readSchedulerStates,
    readHighWaterMark,
    sign,
  };
  if (sleep !== undefined) source.sleep = sleep;
  if (nowMs !== undefined) source.nowMs = nowMs;
  return source;
}
