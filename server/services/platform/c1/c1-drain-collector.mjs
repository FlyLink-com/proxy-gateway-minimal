// D1 C1 — production drain collector (T07 (c)).
//
// The collector gathers production drain evidence. It does NOT judge it.
//
// Boundary — collector vs verifier (read the three files before changing
// this one):
//   * Verifier, C1 side: `requireC1Drain` in c1-drain-bound-handoff.mjs.
//     It checks the Ed25519 signature, the record digest, the time
//     window, and `completed + stopped == inflight` with `unresolved == 0`.
//     Its own comment says it verifies the attestation; it does not
//     discover or drain real jobs.
//   * Verifier, shared side: `createDrainTracker` / `assertDrained` in
//     d1-card9-freeze-drain-coordinator.mjs — drain is complete only when
//     inflight writes AND callbacks are both empty, the scheduler is
//     quiesced, and two HWM observations agree. `d1-freeze-executor.mjs`
//     A2 judges the same facts live: getInFlightStatus() reads 0 plus two
//     equal HWM observations 60 s apart, each equal to the lock receipt's
//     HWM. The T2 two-sided gate judges V-1..V-8 (V-4 scheduler still
//     quiet, V-5 HWM matches the freeze receipt, per the coordinator
//     header); V-1..V-3 / V-6..V-8 have no definition in repo code, so
//     this module does not claim to feed them.
//   * Collector (this module): observes and records only. It never
//     decides pass/fail, never transitions phase (T1/T2/T3/T5/R1 are the
//     coordinator's, untouched here), never stops a scheduler, never
//     executes a drain, and never writes the business database. Every
//     read below is read-only: the HWM scan is SELECTs, the in-flight
//     status is a counter snapshot, scheduler states and outstanding jobs
//     are caller-supplied observations, inventory digests are
//     caller-computed. A drain that is still in flight is recorded
//     faithfully with unresolved > 0 — the verifier refuses it; the
//     collector does not hide it and does not throw for it.
//
// What is collected (all of it, or the collection fails closed — a
// missing item is an error, never a silent default):
//   1. drain scope — tables / key ranges to be drained;
//   2. in-flight business-write list — per-item {id, kind, state} plus
//      the traffic-accounting counters of every poll read. The source
//      must retain an item that settles for at least one poll interval
//      after it settles, so the collector observes the settlement
//      instead of the item vanishing between polls;
//   3. outstanding jobs — caller-asserted {ref, kind} plus a checkable
//      `source` naming where the assertion can be verified (mirrors the
//      freeze receipt's outstandingJobs, which are caller-asserted too);
//   4. scheduler stop-write state — per-job {stopped, evidence} for
//      every known scheduler job (SCHEDULER_JOBS, W-111..W-120 + METERING);
//   5. two HWM observations — Agent-only HWM (c1 writer-freeze-receipt,
//      excludes both authority tables), hwmIntervalMs apart, for the A2
//      stability comparison. The collector records both; equality is the
//      verifier's comparison, not the collector's.
//
// The signed record is exactly the 18-field record `requireC1Drain`
// expects (kind `c1-agent-drain-v1`): the 9 basis fields plus
// capturedAt / fencedReadAt / sourceInventory / nodeInventory /
// inflight / completed / stopped / unresolved. `fencedReadAt` is the
// first HWM observation's timestamp; `capturedAt` is the assembly time.
// The detail envelope is signed too, with the same key, over its
// canonical bytes: `detailDigest` is the SHA-256 of encode(detail) and
// `detailSignature` is the Ed25519 signature of the same bytes. The
// The record stays exactly 18 fields — requireC1Drain rejects any other
// key count — so the detail binding lives in the envelope, not the
// record. The detail carries `recordDigest` (the SHA-256 of
// encode(record)), so the detail is cryptographically bound to this
// exact record, not merely to a matching timestamp.
// verifyDrainEvidenceCompleteness recomputes the digest, checks the
// binding, and verifies the signature when given the collector public
// key, so a detail modified after collection — or spliced in from
// another receipt — fails validation. The C1 gate (requireC1Drain)
// enforces the same checks at the gate: it verifies the record
// signature AND the detail signature with the collector key and refuses
// a detail that does not belong to the record.
// Envelope versions: schemaVersion 2 is the current envelope (detail
// carries recordDigest). A schemaVersion 1 receipt is recognised and
// refused with an explicit version code, at the gate and here. It is
// preserved exactly as collected: never re-signed, never rewritten.
// The only path to a gate-acceptable receipt is a fresh collection.
// All production inputs are injected (db handle, status readers, signer,
// clock, sleep): this module holds no production wiring and opens no
// connection, so the same code runs against a synthetic database in
// tests and against live sources only through an explicit caller.

import {createHash, sign as ed25519Sign, verify as ed25519Verify} from 'node:crypto';

import {SCHEDULER_JOBS} from '../d1-stage2-freeze-drain.mjs';
import {readHighWaterMark as readAgentHighWaterMark} from './writer-freeze-receipt.mjs';
import {hasHwmContent} from '../freeze-hwm-content.mjs';
import {encode} from './c1-target-offline.mjs';

export const DRAIN_COLLECTOR_SCHEMA_VERSION = 2;
// Envelope version 2: the detail carries `recordDigest`, binding it to
// the exact record it was collected with. A schemaVersion 1 receipt —
// collected before this binding existed — is recognised and refused
// with an explicit version code, at the gate and in the completeness
// check. It is preserved exactly as collected: never re-signed, never
// rewritten. The only path to a gate-acceptable receipt is a fresh
// collection with the current collector.
export const DRAIN_COLLECTOR_RECORD_KIND = 'c1-agent-drain-v1';
export const DRAIN_EVIDENCE_TYPE = 'c1-agent-drain-evidence';

// A2 stability interval: two HWM observations 60 s apart (d1-freeze-executor.mjs).
// This is a floor, not a suggestion: collectDrainEvidence refuses any shorter
// interval, including 0 — two observations taken at the same instant always
// agree and prove nothing about stability.
export const DRAIN_HWM_INTERVAL_MS = 60000;
// Drain-tracker default timeout is 10 minutes (coordinator, design §3).
export const DRAIN_INFLIGHT_TIMEOUT_MS = 600000;
export const DRAIN_INFLIGHT_POLL_MS = 1000;

const DRAIN_BASIS_FIELDS = Object.freeze([
  'intent', 'source', 'target', 'scope', 'version', 'snapshot',
  't1', 'manifest', 'frozenEpoch',
]);
const WRITE_STATES = Object.freeze(['inflight', 'completed', 'stopped']);
const SHA256_HEX = /^[0-9a-f]{64}$/;

export class DrainCollectorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DrainCollectorError';
    this.code = code;
  }
}

export function isDrainCollectorError(error) {
  return error instanceof DrainCollectorError;
}

function fail(code, message) {
  throw new DrainCollectorError(code, message);
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function isSha256Hex(value) {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

function requireNonEmptyString(value, field, code) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(code, `${field} must be a non-empty string`);
  }
  return value;
}

function requireFunction(value, field, code) {
  if (typeof value !== 'function') {
    fail(code, `${field} must be a function`);
  }
  return value;
}

function validateBasis(basis, nowMs) {
  if (!basis || typeof basis !== 'object' || Array.isArray(basis)) {
    fail('c1_drain_collector_basis_invalid', 'drain collection requires a basis object');
  }
  for (const field of DRAIN_BASIS_FIELDS) {
    if (basis[field] === undefined) {
      fail('c1_drain_collector_basis_invalid', `drain basis is missing field: ${field}`);
    }
  }
  for (const field of ['intent', 'source', 'target', 'scope', 'version', 'snapshot']) {
    requireNonEmptyString(basis[field], `basis.${field}`, 'c1_drain_collector_basis_invalid');
  }
  if (basis.scope !== 'agent-only') {
    fail('c1_drain_collector_basis_invalid', 'drain basis scope must be agent-only');
  }
  for (const field of ['t1', 'manifest']) {
    if (!isSha256Hex(basis[field])) {
      fail('c1_drain_collector_basis_invalid', `basis.${field} must be a SHA-256 hex digest`);
    }
  }
  if (!Number.isSafeInteger(basis.frozenEpoch) || basis.frozenEpoch < 1 || basis.frozenEpoch > 2147483647) {
    fail('c1_drain_collector_basis_invalid', 'basis.frozenEpoch must be an integer in 1..2147483647');
  }
  if (!Number.isSafeInteger(basis.expiresAt) || basis.expiresAt <= 0) {
    fail('c1_drain_collector_basis_invalid', 'basis.expiresAt must be a positive integer (ms epoch)');
  }
  if (nowMs >= basis.expiresAt) {
    fail('c1_drain_collector_basis_invalid', 'drain basis window has already expired at collection time');
  }
  return basis;
}

function validateDrainScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    fail('c1_drain_collector_scope_invalid', 'drain collection requires a drain scope object');
  }
  if (!Array.isArray(scope.tables) || scope.tables.length === 0
    || scope.tables.some((t) => typeof t !== 'string' || t.length === 0)) {
    fail('c1_drain_collector_scope_invalid', 'drain scope requires a non-empty list of table names');
  }
  if (!Array.isArray(scope.keyRanges)) {
    fail('c1_drain_collector_scope_invalid', 'drain scope requires a keyRanges array (empty means whole-table scope)');
  }
  for (const range of scope.keyRanges) {
    if (!range || typeof range !== 'object' || Array.isArray(range)
      || typeof range.table !== 'string' || range.table.length === 0
      || typeof range.start !== 'string' || range.start.length === 0
      || typeof range.end !== 'string' || range.end.length === 0) {
      fail('c1_drain_collector_scope_invalid', 'each drain key range requires non-empty table/start/end strings');
    }
    if (!scope.tables.includes(range.table)) {
      fail('c1_drain_collector_scope_invalid', `drain key range names a table outside the drain scope: ${range.table}`);
    }
  }
  return {tables: [...scope.tables], keyRanges: scope.keyRanges.map((r) => ({...r}))};
}

// Scheduler state is an observation, not a verdict: a job whose
// `stopped` is false is recorded faithfully (the V-4 gate judges it).
// What fails here is a MISSING job — the evidence would be incomplete.
function validateSchedulerStates(states) {
  if (!states || typeof states !== 'object' || Array.isArray(states)) {
    fail('c1_drain_collector_scheduler_incomplete', 'drain collection requires per-job scheduler states');
  }
  const jobs = [];
  for (const job of SCHEDULER_JOBS) {
    const state = states[job.id];
    if (state === undefined) {
      fail('c1_drain_collector_scheduler_incomplete', `scheduler state is missing for job ${job.id} (${job.name}) — refusing to collect without it, not assuming it is stopped`);
    }
    if (!state || typeof state !== 'object' || Array.isArray(state) || typeof state.stopped !== 'boolean') {
      fail('c1_drain_collector_scheduler_incomplete', `scheduler state for job ${job.id} must be an object with a boolean stopped field`);
    }
    requireNonEmptyString(state.evidence, `scheduler evidence for job ${job.id}`, 'c1_drain_collector_scheduler_incomplete');
    jobs.push({id: job.id, name: job.name, stopped: state.stopped, evidence: state.evidence});
  }
  const extra = Object.keys(states).filter((id) => !SCHEDULER_JOBS.some((job) => job.id === id));
  if (extra.length > 0) {
    fail('c1_drain_collector_scheduler_incomplete', `scheduler states name unknown jobs: ${extra.join(', ')}`);
  }
  return {jobs, stoppedCount: jobs.filter((j) => j.stopped).length, totalJobs: jobs.length};
}

function validateOutstandingJobs(jobs) {
  if (!Array.isArray(jobs)) {
    fail('c1_drain_collector_outstanding_jobs_invalid', 'drain collection requires an outstanding-jobs array (empty means the caller asserts none outstanding)');
  }
  const normalized = jobs.map((job, index) => {
    if (!job || typeof job !== 'object' || Array.isArray(job)) {
      fail('c1_drain_collector_outstanding_jobs_invalid', `outstanding job ${index} must be an object`);
    }
    requireNonEmptyString(job.ref, `outstanding job ${index} ref`, 'c1_drain_collector_outstanding_jobs_invalid');
    requireNonEmptyString(job.kind, `outstanding job ${index} kind`, 'c1_drain_collector_outstanding_jobs_invalid');
    // `source` is what makes a caller assertion checkable: without it
    // the job list is an unverifiable claim, not evidence.
    requireNonEmptyString(job.source, `outstanding job ${index} source`, 'c1_drain_collector_outstanding_jobs_invalid');
    return {ref: job.ref, kind: job.kind, source: job.source};
  });
  const refs = new Set(normalized.map((j) => j.ref));
  if (refs.size !== normalized.length) {
    fail('c1_drain_collector_outstanding_jobs_invalid', 'outstanding jobs contain a duplicate ref');
  }
  return {count: normalized.length, jobs: normalized, assertedEmpty: normalized.length === 0};
}

function validateInventoryDigests(digests) {
  if (!digests || typeof digests !== 'object' || Array.isArray(digests)) {
    fail('c1_drain_collector_inventory_invalid', 'drain collection requires source/node inventory digests');
  }
  if (!isSha256Hex(digests.sourceInventory) || !isSha256Hex(digests.nodeInventory)) {
    fail('c1_drain_collector_inventory_invalid', 'sourceInventory and nodeInventory must be SHA-256 hex digests computed by the caller from live inventory reads');
  }
  return {sourceInventory: digests.sourceInventory, nodeInventory: digests.nodeInventory};
}

// The HWM observation is a stability fingerprint, not a verdict: the
// collector records the complete content mark and never compares two
// observations.
function validateHwmObservation(mark, label) {
  if (!mark || typeof mark !== 'object' || Array.isArray(mark)
    || !hasHwmContent(mark) || !Number.isSafeInteger(mark.totalRows) || mark.totalRows < 0) {
    fail('c1_drain_collector_hwm_invalid', `${label} high-water mark is malformed`);
  }
  let summed = 0;
  for (const entry of mark.tables) {
    if (!entry || typeof entry.table !== 'string' || entry.table.length === 0
      || !Number.isSafeInteger(entry.rowCount) || entry.rowCount < 0
      || (entry.maxUpdatedAt !== null && typeof entry.maxUpdatedAt !== 'string')) {
      fail('c1_drain_collector_hwm_invalid', `${label} high-water mark entry is malformed`);
    }
    summed += entry.rowCount;
  }
  if (summed !== mark.totalRows) {
    fail('c1_drain_collector_hwm_invalid', `${label} high-water mark total does not match its tables`);
  }
  return {
    contentDefinition: mark.contentDefinition,
    tables: mark.tables.map((entry) => ({...entry})),
    totalRows: mark.totalRows,
  };
}

export function verifyDrainHwmObservations(hwm) {
  if (!Array.isArray(hwm?.observations) || hwm.observations.length !== 2) {
    fail('c1_drain_collector_incomplete', 'drain evidence must carry exactly two high-water-mark observations');
  }
  for (const [index, observation] of hwm.observations.entries()) {
    if (!Number.isSafeInteger(observation?.at)) {
      fail('c1_drain_collector_incomplete', `high-water-mark observation ${index + 1} has no timestamp`);
    }
    validateHwmObservation(observation.mark, `observation ${index + 1}`);
  }
}

// One in-flight poll read. `writes` is the per-item inventory the
// counts alone cannot provide: without it the collector cannot name
// what is in flight, so a missing list is a missing item, not "zero".
function readInflightOnce(getInFlightStatus, at) {
  const status = getInFlightStatus();
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    fail('c1_drain_collector_inflight_invalid', 'getInFlightStatus must return an object');
  }
  for (const field of ['inFlightObservations', 'inFlightDeltaSampleWrites', 'inFlightCumulativeSampleWrites']) {
    if (!Number.isSafeInteger(status[field]) || status[field] < 0) {
      fail('c1_drain_collector_inflight_invalid', `getInFlightStatus.${field} must be a non-negative integer`);
    }
  }
  if (typeof status.quiesced !== 'boolean') {
    fail('c1_drain_collector_inflight_invalid', 'getInFlightStatus.quiesced must be a boolean');
  }
  if (!Array.isArray(status.writes)) {
    fail('c1_drain_collector_inflight_inventory_missing', 'getInFlightStatus must return a writes item list — counters alone cannot name what is in flight, so a missing list is refused, not read as zero');
  }
  const writes = status.writes.map((write, index) => {
    if (!write || typeof write !== 'object' || Array.isArray(write)) {
      fail('c1_drain_collector_inflight_invalid', `in-flight write ${index} must be an object`);
    }
    requireNonEmptyString(write.id, `in-flight write ${index} id`, 'c1_drain_collector_inflight_invalid');
    requireNonEmptyString(write.kind, `in-flight write ${index} kind`, 'c1_drain_collector_inflight_invalid');
    if (!WRITE_STATES.includes(write.state)) {
      fail('c1_drain_collector_inflight_invalid', `in-flight write ${write.id} state must be one of ${WRITE_STATES.join(', ')}`);
    }
    return {id: write.id, kind: write.kind, state: write.state};
  });
  const writeIds = new Set(writes.map((w) => w.id));
  if (writeIds.size !== writes.length) {
    fail('c1_drain_collector_inflight_invalid', 'in-flight write list contains a duplicate id');
  }
  return {
    at,
    inFlightObservations: status.inFlightObservations,
    inFlightDeltaSampleWrites: status.inFlightDeltaSampleWrites,
    inFlightCumulativeSampleWrites: status.inFlightCumulativeSampleWrites,
    quiesced: status.quiesced,
    writes,
  };
}

function isQuietRead(read) {
  return read.inFlightObservations === 0
    && read.inFlightDeltaSampleWrites === 0
    && read.inFlightCumulativeSampleWrites === 0
    && read.quiesced === true
    && !read.writes.some((w) => w.state === 'inflight');
}

// Per-item disposition over the poll window. Every item the source
// lists enters the signed counts: an item first seen already terminal
// settled during the window (the poll contract requires the source to
// retain settled items for at least one poll interval), so it counts as
// inflight + completed/stopped — otherwise work that completed
// mid-window would be invisible to the verifier's arithmetic. Such
// items stay listed separately in terminalAtFirstSight so the detail
// names them.
function dispositionCounts(reads) {
  const seen = new Map();
  const terminalAtFirstSight = [];
  for (const read of reads) {
    for (const write of read.writes) {
      const prior = seen.get(write.id);
      if (!prior) {
        if (write.state === 'inflight') {
          seen.set(write.id, {id: write.id, kind: write.kind, firstState: 'inflight', lastState: 'inflight'});
        } else {
          terminalAtFirstSight.push({id: write.id, kind: write.kind, state: write.state, at: read.at});
          seen.set(write.id, {id: write.id, kind: write.kind, firstState: write.state, lastState: write.state});
        }
      } else {
        prior.lastState = write.state;
      }
    }
  }
  const items = [...seen.values()].map((item) => ({
    ...item,
    disposition: item.lastState === 'inflight' ? 'unresolved' : item.lastState,
  }));
  const counts = {
    inflight: items.length,
    completed: items.filter((i) => i.disposition === 'completed').length,
    stopped: items.filter((i) => i.disposition === 'stopped').length,
    unresolved: items.filter((i) => i.disposition === 'unresolved').length,
  };
  return {items, counts, terminalAtFirstSight};
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Collect production drain evidence. Read-only: nothing here writes the
// business database, changes the authority phase, stops a scheduler, or
// executes a drain. A still-busy drain is returned faithfully with
// unresolved > 0; only missing evidence throws.
export async function collectDrainEvidence({
  basis,
  db = null,
  readHighWaterMark = readAgentHighWaterMark,
  getInFlightStatus,
  readSchedulerStates,
  readOutstandingJobs,
  readDrainScope,
  readInventoryDigests,
  sign,
  sleep = defaultSleep,
  hwmIntervalMs = DRAIN_HWM_INTERVAL_MS,
  inflightPollIntervalMs = DRAIN_INFLIGHT_POLL_MS,
  inflightTimeoutMs = DRAIN_INFLIGHT_TIMEOUT_MS,
  nowMs = Date.now,
} = {}) {
  if (!Number.isSafeInteger(hwmIntervalMs) || hwmIntervalMs < DRAIN_HWM_INTERVAL_MS) {
    fail('c1_drain_collector_config_invalid', `hwmIntervalMs must be an integer of at least ${DRAIN_HWM_INTERVAL_MS} ms (the A2 stability interval — a shorter interval, including 0, would let the two observations agree trivially)`);
  }
  if (!Number.isSafeInteger(inflightPollIntervalMs) || inflightPollIntervalMs <= 0) {
    fail('c1_drain_collector_config_invalid', 'inflightPollIntervalMs must be a positive integer (ms)');
  }
  if (!Number.isSafeInteger(inflightTimeoutMs) || inflightTimeoutMs <= 0) {
    fail('c1_drain_collector_config_invalid', 'inflightTimeoutMs must be a positive integer (ms)');
  }
  requireFunction(nowMs, 'nowMs', 'c1_drain_collector_config_invalid');
  requireFunction(sleep, 'sleep', 'c1_drain_collector_config_invalid');
  requireFunction(sign, 'sign', 'c1_drain_collector_source_missing');
  requireFunction(getInFlightStatus, 'getInFlightStatus', 'c1_drain_collector_source_missing');
  requireFunction(readSchedulerStates, 'readSchedulerStates', 'c1_drain_collector_source_missing');
  requireFunction(readOutstandingJobs, 'readOutstandingJobs', 'c1_drain_collector_source_missing');
  requireFunction(readDrainScope, 'readDrainScope', 'c1_drain_collector_source_missing');
  requireFunction(readInventoryDigests, 'readInventoryDigests', 'c1_drain_collector_source_missing');
  requireFunction(readHighWaterMark, 'readHighWaterMark', 'c1_drain_collector_source_missing');
  if (!db || typeof db.prepare !== 'function') {
    fail('c1_drain_collector_source_missing', 'drain collection requires a database handle for the high-water-mark reads');
  }

  validateBasis(basis, nowMs());

  const drainScope = validateDrainScope(readDrainScope());
  const scheduler = validateSchedulerStates(readSchedulerStates());
  const outstandingJobs = validateOutstandingJobs(readOutstandingJobs());

  // HWM observation 1 — the fenced read. Its timestamp is fencedReadAt.
  const fencedReadAt = nowMs();
  const hwmFirst = validateHwmObservation(readHighWaterMark(db), 'first');

  // In-flight poll: record every read until quiet or the timeout. The
  // loop is bounded by both the clock deadline and a read cap, so a
  // clock that never advances cannot spin forever.
  const reads = [];
  const pollDeadlineMs = nowMs() + inflightTimeoutMs;
  const maxReads = Math.floor(inflightTimeoutMs / inflightPollIntervalMs) + 2;
  let read = readInflightOnce(getInFlightStatus, nowMs());
  reads.push(read);
  while (!isQuietRead(read) && nowMs() < pollDeadlineMs && reads.length < maxReads) {
    await sleep(inflightPollIntervalMs);
    read = readInflightOnce(getInFlightStatus, nowMs());
    reads.push(read);
  }
  const inflight = dispositionCounts(reads);

  // HWM observation 2, a full interval after observation 1's read.
  // The two marks are recorded verbatim; whether they agree is the
  // verifier's (A2) comparison, not this module's.
  await sleep(hwmIntervalMs);
  const hwmSecond = validateHwmObservation(readHighWaterMark(db), 'second');

  const inventories = validateInventoryDigests(readInventoryDigests());
  const capturedAt = nowMs();
  if (capturedAt < fencedReadAt) {
    fail('c1_drain_collector_clock_invalid', 'collector clock moved backwards between the fenced read and assembly');
  }
  if (capturedAt >= basis.expiresAt) {
    fail('c1_drain_collector_basis_invalid', 'drain basis window expired during collection');
  }

  const record = {
    intent: basis.intent,
    source: basis.source,
    target: basis.target,
    scope: basis.scope,
    version: basis.version,
    snapshot: basis.snapshot,
    t1: basis.t1,
    manifest: basis.manifest,
    frozenEpoch: basis.frozenEpoch,
    kind: DRAIN_COLLECTOR_RECORD_KIND,
    capturedAt,
    fencedReadAt,
    sourceInventory: inventories.sourceInventory,
    nodeInventory: inventories.nodeInventory,
    inflight: inflight.counts.inflight,
    completed: inflight.counts.completed,
    stopped: inflight.counts.stopped,
    unresolved: inflight.counts.unresolved,
  };
  const bytes = encode(record);
  const signature = sign(bytes);
  if (!(signature instanceof Uint8Array) || signature.length !== 64) {
    fail('c1_drain_collector_signature_invalid', 'collector signer must return a 64-byte Ed25519 signature');
  }
  const digest = sha256Hex(bytes);

  // The detail is signed with the same key over its canonical bytes,
  // so a detail modified after collection fails validation (see the
  // header comment): the record alone cannot carry this binding,
  // because requireC1Drain rejects any record that is not exactly
  // the 18 fields.
  const detail = {
    // Binds this detail to the exact record above: the gate and the
    // completeness check both require detail.recordDigest === digest,
    // so a detail from any other receipt fails even though its own
    // digest and signature verify.
    recordDigest: digest,
    drainScope,
    scheduler,
    outstandingJobs,
    inflight: {
      reads: reads.map((r) => ({
        at: r.at,
        inFlightObservations: r.inFlightObservations,
        inFlightDeltaSampleWrites: r.inFlightDeltaSampleWrites,
        inFlightCumulativeSampleWrites: r.inFlightCumulativeSampleWrites,
        quiesced: r.quiesced,
        writeIds: r.writes.map((w) => w.id),
      })),
      items: inflight.items,
      counts: inflight.counts,
      terminalAtFirstSight: inflight.terminalAtFirstSight,
      pollReads: reads.length,
      timedOut: !isQuietRead(read),
    },
    hwm: {
      observations: [
        {at: fencedReadAt, mark: hwmFirst},
        {at: nowMs(), mark: hwmSecond},
      ],
      intervalMs: hwmIntervalMs,
    },
    inventories,
    collectedAt: capturedAt,
    fencedReadAt,
  };
  const detailBytes = encode(detail);
  const detailSignature = sign(detailBytes);
  if (!(detailSignature instanceof Uint8Array) || detailSignature.length !== 64) {
    fail('c1_drain_collector_signature_invalid', 'collector signer must return a 64-byte Ed25519 signature for the detail');
  }
  const detailDigest = sha256Hex(detailBytes);

  const evidence = {
    type: DRAIN_EVIDENCE_TYPE,
    schemaVersion: DRAIN_COLLECTOR_SCHEMA_VERSION,
    record,
    signature,
    digest,
    detail,
    detailDigest,
    detailSignature,
    summary: '',
  };
  evidence.summary = summarizeDrainEvidence(evidence);
  verifyDrainEvidenceCompleteness(evidence);
  return evidence;
}

// Evidence completeness validation. Fails closed on any missing or
// inconsistent item; it never judges the drain itself — unresolved > 0,
// a running scheduler, or differing HWM observations are complete
// evidence of an incomplete drain, and the verifier (not this check)
// refuses them.
//
// The detail digest and signature are verified here, after the
// structural checks, so a structurally broken detail still reports its
// own code first: a detail modified after collection fails on the
// digest (keyless), and — when the collector public key is passed —
// on the signature. Pass the key whenever it is available: the digest
// alone proves the detail is unchanged since collection, the signature
// additionally proves it was signed by the collector key holder. The
// version is checked first: a schemaVersion 1 receipt fails with
// c1_drain_collector_version_unsupported and is never upgraded in
// place. After the digest, the binding is checked: detail.recordDigest
// must equal the record digest and the shared event fields must match,
// so a detail spliced in from another receipt fails even though its
// own digest and signature verify.
export function verifyDrainEvidenceCompleteness(evidence, collectorKey = null) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)
    || evidence.type !== DRAIN_EVIDENCE_TYPE) {
    fail('c1_drain_collector_incomplete', 'drain evidence envelope is malformed');
  }
  if (evidence.schemaVersion !== DRAIN_COLLECTOR_SCHEMA_VERSION) {
    fail('c1_drain_collector_version_unsupported', `drain evidence schemaVersion ${evidence.schemaVersion} is not supported (expected ${DRAIN_COLLECTOR_SCHEMA_VERSION}) — the receipt is preserved as collected and must be re-collected with the current collector, never re-signed or rewritten`);
  }
  const {record, signature, digest, detail, detailDigest, detailSignature} = evidence;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    fail('c1_drain_collector_incomplete', 'drain evidence has no record');
  }
  const expectedKeys = [...DRAIN_BASIS_FIELDS, 'kind', 'capturedAt', 'fencedReadAt', 'sourceInventory', 'nodeInventory', 'inflight', 'completed', 'stopped', 'unresolved'].sort();
  const actualKeys = Object.keys(record).sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    fail('c1_drain_collector_incomplete', `drain record must carry exactly the 18 requireC1Drain fields (got: ${actualKeys.join(', ')})`);
  }
  if (record.kind !== DRAIN_COLLECTOR_RECORD_KIND) {
    fail('c1_drain_collector_incomplete', `drain record kind must be ${DRAIN_COLLECTOR_RECORD_KIND}`);
  }
  if (!Number.isSafeInteger(record.capturedAt) || !Number.isSafeInteger(record.fencedReadAt)
    || record.fencedReadAt > record.capturedAt) {
    fail('c1_drain_collector_incomplete', 'drain record timestamps must be integers with fencedReadAt <= capturedAt');
  }
  if (!isSha256Hex(record.sourceInventory) || !isSha256Hex(record.nodeInventory)) {
    fail('c1_drain_collector_incomplete', 'drain record inventory digests must be SHA-256 hex');
  }
  for (const field of ['inflight', 'completed', 'stopped', 'unresolved']) {
    if (!Number.isSafeInteger(record[field]) || record[field] < 0) {
      fail('c1_drain_collector_incomplete', `drain record ${field} must be a non-negative integer`);
    }
  }
  if (record.completed + record.stopped + record.unresolved !== record.inflight) {
    fail('c1_drain_collector_counts_mismatch', 'drain record counts do not add up: completed + stopped + unresolved must equal inflight');
  }
  if (!(signature instanceof Uint8Array) || signature.length !== 64) {
    fail('c1_drain_collector_incomplete', 'drain evidence signature must be a 64-byte Uint8Array');
  }
  if (!isSha256Hex(digest) || digest !== sha256Hex(encode(record))) {
    fail('c1_drain_collector_digest_mismatch', 'drain evidence digest does not match its record');
  }
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
    fail('c1_drain_collector_incomplete', 'drain evidence has no detail');
  }
  validateDrainScope(detail.drainScope);
  const scheduler = validateSchedulerStates(
    Object.fromEntries(detail.scheduler.jobs.map((j) => [j.id, {stopped: j.stopped, evidence: j.evidence}])),
  );
  if (scheduler.stoppedCount !== detail.scheduler.stoppedCount || scheduler.totalJobs !== detail.scheduler.totalJobs) {
    fail('c1_drain_collector_incomplete', 'drain evidence scheduler summary does not match its jobs');
  }
  validateOutstandingJobs(detail.outstandingJobs.jobs);
  if (detail.outstandingJobs.count !== detail.outstandingJobs.jobs.length) {
    fail('c1_drain_collector_incomplete', 'drain evidence outstanding-job count does not match its jobs');
  }
  validateInventoryDigests(detail.inventories);
  if (!detail.inflight || typeof detail.inflight !== 'object' || Array.isArray(detail.inflight)
    || !Array.isArray(detail.inflight.reads) || detail.inflight.reads.length === 0
    || !Array.isArray(detail.inflight.items) || !Array.isArray(detail.inflight.terminalAtFirstSight)) {
    fail('c1_drain_collector_incomplete', 'drain evidence is missing its in-flight reads or item list');
  }
  const counts = detail.inflight.counts;
  if (!counts || typeof counts !== 'object'
    || counts.inflight !== record.inflight || counts.completed !== record.completed
    || counts.stopped !== record.stopped || counts.unresolved !== record.unresolved) {
    fail('c1_drain_collector_counts_mismatch', 'drain evidence detail counts do not match its signed record');
  }
  verifyDrainHwmObservations(detail.hwm);
  // Detail binding: the detail must be exactly what the collector
  // signed. A value changed after collection — a scheduler flag, a
  // HWM mark, an outstanding job — changes the canonical bytes and
  // fails here, even though the record signature still verifies.
  if (!isSha256Hex(detailDigest) || detailDigest !== sha256Hex(encode(detail))) {
    fail('c1_drain_collector_digest_mismatch', 'drain evidence detail digest does not match its detail — the detail was modified after collection');
  }
  // Binding: this detail must belong to this record — the same
  // collection event. A detail spliced in from another receipt has a
  // valid digest and signature of its own, so only the binding catches
  // it: its recordDigest names the other receipt, and its event fields
  // (collectedAt, fencedReadAt, inventories) differ.
  if (detail.recordDigest !== digest
    || detail.collectedAt !== record.capturedAt
    || detail.fencedReadAt !== record.fencedReadAt
    || !detail.inventories || detail.inventories.sourceInventory !== record.sourceInventory
    || detail.inventories.nodeInventory !== record.nodeInventory) {
    fail('c1_drain_collector_binding_mismatch', 'drain evidence detail does not belong to its record — the detail was spliced in from a different collection event');
  }
  if (!(detailSignature instanceof Uint8Array) || detailSignature.length !== 64) {
    fail('c1_drain_collector_incomplete', 'drain evidence detail signature must be a 64-byte Uint8Array');
  }
  if (collectorKey !== null) {
    if (!collectorKey || collectorKey.type !== 'public' || collectorKey.asymmetricKeyType !== 'ed25519') {
      fail('c1_drain_collector_incomplete', 'collector key must be an Ed25519 public key object');
    }
    if (!ed25519Verify(null, encode(detail), collectorKey, detailSignature)) {
      fail('c1_drain_collector_signature_invalid', 'drain evidence detail signature does not verify against the collector key');
    }
  }
  return {valid: true, digest};
}

// Human-readable summary of the collected evidence. States observed
// facts only; the words pass/fail/drained appear nowhere here — the
// verdict belongs to the verifier.
export function summarizeDrainEvidence(evidence) {
  const {record, detail} = evidence;
  const hwm = detail.hwm.observations;
  const hwmIdentical = JSON.stringify(hwm[0].mark) === JSON.stringify(hwm[1].mark);
  const running = detail.scheduler.jobs.filter((j) => !j.stopped).map((j) => j.id);
  const lines = [
    `drain evidence ${evidence.type} v${evidence.schemaVersion} (snapshot ${record.snapshot}, intent ${record.intent})`,
    `drain scope: tables ${detail.drainScope.tables.join(', ')}; key ranges ${detail.drainScope.keyRanges.length}`,
    `scheduler states observed: ${detail.scheduler.stoppedCount}/${detail.scheduler.totalJobs} stopped${running.length > 0 ? `; still running: ${running.join(', ')}` : ''}`,
    `outstanding jobs (caller-asserted, source-named): ${detail.outstandingJobs.count}${detail.outstandingJobs.assertedEmpty ? ' (caller asserts none outstanding)' : ''}`,
    `in-flight items observed: ${record.inflight} (completed ${record.completed}, stopped ${record.stopped}, unresolved ${record.unresolved}); poll reads ${detail.inflight.pollReads}`,
    `high-water-mark observation 1 at ${new Date(hwm[0].at).toISOString()}: totalRows ${hwm[0].mark.totalRows}`,
    `high-water-mark observation 2 at ${new Date(hwm[1].at).toISOString()}: totalRows ${hwm[1].mark.totalRows}`,
    `high-water-mark observations identical: ${hwmIdentical ? 'yes' : 'no'} (stability comparison belongs to the A2 verifier)`,
    `record digest: ${evidence.digest}`,
  ];
  return lines.join('\n');
}

// Factual inputs for the verifiers, derived from collected evidence.
// These are observations, not verdicts: V-4 (scheduler still quiet)
// and V-5 (HWM matches the freeze receipt) are decided by the T2 gate,
// which also holds the freeze receipt this module never sees; the C1
// gate (requireC1Drain) decides on the signed record's counts.
export function drainEvidenceVerificationInputs(evidence) {
  verifyDrainEvidenceCompleteness(evidence);
  const {record, detail} = evidence;
  const hwm = detail.hwm.observations;
  const finalRead = detail.inflight.reads[detail.inflight.reads.length - 1];
  return {
    scheduler: {
      allStopped: detail.scheduler.stoppedCount === detail.scheduler.totalJobs,
      stoppedCount: detail.scheduler.stoppedCount,
      totalJobs: detail.scheduler.totalJobs,
      running: detail.scheduler.jobs.filter((j) => !j.stopped).map((j) => j.id),
    },
    hwm: {
      observations: 2,
      identical: JSON.stringify(hwm[0].mark) === JSON.stringify(hwm[1].mark),
      firstTotalRows: hwm[0].mark.totalRows,
      secondTotalRows: hwm[1].mark.totalRows,
      first: hwm[0].mark,
      second: hwm[1].mark,
    },
    inflight: {
      inflight: record.inflight,
      completed: record.completed,
      stopped: record.stopped,
      unresolved: record.unresolved,
      countersAllZeroAtFinalRead: finalRead.inFlightObservations === 0
        && finalRead.inFlightDeltaSampleWrites === 0
        && finalRead.inFlightCumulativeSampleWrites === 0,
      finalQuiesced: finalRead.quiesced,
    },
  };
}

// Convenience signer for tests and tooling: Ed25519 sign with a
// caller-held private key. Production callers supply their own `sign`;
// this module never generates or stores a collector key.
export function createEd25519Signer(privateKey) {
  if (!privateKey || typeof privateKey !== 'object' || privateKey.asymmetricKeyType !== 'ed25519') {
    fail('c1_drain_collector_signer_invalid', 'collector signer requires an Ed25519 private key object');
  }
  return (bytes) => ed25519Sign(null, bytes, privateKey);
}
