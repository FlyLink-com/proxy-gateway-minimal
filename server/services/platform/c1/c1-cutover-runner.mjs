// BWH one-shot cutover runner (G1 production entry).
//
// Assembly only: validates the handover-channel file, runs the release
// gates in fixed order, constructs the operator (host lock) + the final
// delta factory, calls `operator.commit` exactly once, and builds the run
// record the D-7 manual-release entry consumes.
//
// Design: `g1-cutover-runner-design-2026-12-06.md` (workspace). Base:
// master 6d4c3770. The library does no handover-file, run-record,
// database, or environment I/O: the only filesystem contact is the lock
// path itself (`lstat` pre-check + the host lock's mkdir/rmdir). All host
// I/O lives in the CLI (`tools/c1-cutover-runner.mjs`).
//
// Red lines:
//   - Never derive an input from another field. A missing or mismatched
//     field stops the run; nothing is guessed from `destination`.
//   - The four O-3 fields travel with the basis: the operator derives
//     `basisHash` / `prepareProof` at call time (#987); this file never
//     writes literal epoch/hash/proof values and never derives them from
//     `destination`.
//   - `afterCommit` is not passed (G1 boundary: absent by default).
//   - Only `commit` is run: no `prepare` / `activate` / `abort` / `resume`
//     verb, no retry, no auto-resume. A non-`activated` report is recorded
//     and returned, never retried.
//   - The D1 write transport is an injected dependency (`target` /
//     `session`). When it is not bound the run stops with
//     `c1_cutover_transport_unbound` before any lock is taken (design §7).
//   - Error objects are never logged and never put in the record: only
//     fixed runner codes are reported. A caught error's message may embed
//     a credential (CodeQL lesson, #984).
import {lstat} from 'node:fs/promises';
import {createC1OperatorWithHostLock, CUTOVER_OPERATOR_LOCK_PATH} from './c1-cutover-operator-host.mjs';
import {createD1ReadFinalDelta} from './c1-d1-data-delta-adapter.mjs';

export {CUTOVER_OPERATOR_LOCK_PATH};

export const CUTOVER_HANDOFF_VERSION = 'c1-cutover-handoff/1';
export const CUTOVER_RUN_RECORD_VERSION = 'c1-cutover-run/1';

// Runner-owned refusal codes. The `delta_*` / `c1_*` codes produced by the
// adapter and the operator are theirs and are recorded as-is in the report;
// these codes are this layer's own gates. None of them is approved
// (O-5 table still draft); they are proposed here for review.
export const CUTOVER_CODES = Object.freeze({
  handoffInvalid: 'c1_cutover_handoff_invalid',
  transportUnbound: 'c1_cutover_transport_unbound',
  sourceUnbound: 'c1_cutover_source_unbound',
  sourceUnreadable: 'c1_cutover_source_unreadable',
  lockHeld: 'c1_lock_held',
  lockUnreadable: 'c1_cutover_lock_unreadable',
  sourceNotFrozen: 'c1_cutover_source_not_frozen',
  targetNotFrozenOrWrong: 'c1_cutover_target_not_frozen_or_wrong',
  recordExists: 'c1_cutover_record_exists',
  commitThrew: 'c1_cutover_commit_threw',
});

const HEX64 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[a-z][a-z0-9_]{0,62}$/;
const isNonEmptyString = x => typeof x === 'string' && x.length > 0;
const isSafeInt = Number.isSafeInteger;
const fail = code => { throw Object.assign(new Error(code), {code}); };
const need = cond => { if (!cond) fail(CUTOVER_CODES.handoffInvalid); };

// Validates the handover-channel file shape and the cross-field bindings
// (design §3.2). Pure: no I/O, no clock. Throws `c1_cutover_handoff_invalid`
// on the first failure; returns the handoff unchanged on success. Deep
// verification (report contents, receipt signatures) stays with the
// coordinator and the card-9 evidence verifier; this only checks presence,
// types, and the bindings the runner can check without a signer.
export function validateCutoverHandoff(handoff) {
  need(handoff && typeof handoff === 'object' && !Array.isArray(handoff));
  need(handoff.version === CUTOVER_HANDOFF_VERSION);
  const pinned = handoff.pinned;
  need(pinned && typeof pinned === 'object' && !Array.isArray(pinned));
  for (const k of ['source', 'target', 'scope', 'version']) need(isNonEmptyString(pinned[k]));
  need(pinned.scope === 'agent-only');
  const basis = handoff.basis;
  need(basis && typeof basis === 'object' && !Array.isArray(basis));
  for (const k of ['intent', 'snapshot', 'checkpoint']) need(isNonEmptyString(basis[k]));
  for (const k of ['t1', 'manifest', 'delta', 'verification']) need(typeof basis[k] === 'string' && HEX64.test(basis[k]));
  for (const k of ['frozenEpoch', 'initialEpoch', 'expiresAt']) need(isSafeInt(basis[k]));
  need(basis.initialEpoch < basis.frozenEpoch);
  for (const k of ['source', 'target', 'scope', 'version']) need(basis[k] === pinned[k]);
  const dest = handoff.destination;
  need(dest && typeof dest === 'object' && !Array.isArray(dest));
  need(isNonEmptyString(dest.snapshotId));
  need(typeof dest.manifestDigest === 'string' && HEX64.test(dest.manifestDigest));
  need(typeof dest.freezeDigest === 'string' && HEX64.test(dest.freezeDigest));
  need(typeof dest.cutoff === 'string' && Number.isFinite(Date.parse(dest.cutoff)));
  need(isNonEmptyString(dest.targetUuid) && isNonEmptyString(dest.workerVersion));
  need(dest.snapshotId === basis.snapshot);
  need(dest.freezeDigest === basis.t1);
  need(dest.manifestDigest === basis.manifest);
  need(dest.targetUuid === basis.target);
  need(dest.workerVersion === basis.version);
  const map = handoff.map;
  need(Array.isArray(map) && map.length > 0);
  for (const def of map) {
    need(def && typeof def === 'object' && !Array.isArray(def));
    need(typeof def.name === 'string' && SAFE_ID.test(def.name));
    need(Array.isArray(def.pk) && def.pk.length > 0);
    need(Array.isArray(def.columns) && def.columns.length > 0);
    const all = [...def.pk, ...def.columns];
    need(all.every(c => typeof c === 'string' && SAFE_ID.test(c)));
    need(new Set(all).size === all.length);
  }
  for (const key of ['baseline', 'frozenSource']) {
    const proj = handoff[key];
    need(Array.isArray(proj) && proj.length === map.length);
    for (let i = 0; i < proj.length; i += 1) {
      const entry = proj[i];
      need(Array.isArray(entry) && entry.length === 2);
      need(entry[0] === map[i].name && Array.isArray(entry[1]));
      need(entry[1].every(row => Array.isArray(row)));
    }
  }
  if (handoff.baseExportDigest !== undefined && handoff.baseExportDigest !== null) {
    need(typeof handoff.baseExportDigest === 'string' && HEX64.test(handoff.baseExportDigest));
  }
  const reports = handoff.reports;
  need(reports && typeof reports === 'object' && !Array.isArray(reports));
  for (const [key, digestKey] of [['deltaReport', 'delta'], ['verificationReport', 'verification']]) {
    const rep = reports[key];
    need(rep && typeof rep === 'object' && !Array.isArray(rep));
    need(typeof rep.reportDigest === 'string' && HEX64.test(rep.reportDigest));
    need(rep.reportDigest === basis[digestKey]);
  }
  // `freezeReceipt` is presence-checked only: its deep shape belongs to
  // the coordinator (`raw.switchToD1`), and the runner must not hard-code
  // a shape it has not verified against the freeze-drain modules.
  need(reports.freezeReceipt !== undefined && reports.freezeReceipt !== null);
  if (reports.v5PrepareEvidence !== undefined && reports.v5PrepareEvidence !== null) {
    const v5 = reports.v5PrepareEvidence;
    need(v5 && typeof v5 === 'object' && !Array.isArray(v5));
    need(v5.intent === basis.intent);
    need(typeof v5.observedAt === 'number' && Number.isFinite(v5.observedAt) && v5.observedAt < basis.expiresAt);
  }
  need(handoff.handover && typeof handoff.handover === 'object' && !Array.isArray(handoff.handover));
  need(isNonEmptyString(handoff.handover.receiptRef));
  for (const k of ['executor', 'reviewer', 'approvalRecord']) need(isNonEmptyString(handoff[k]));
  return handoff;
}

// Builds the run record (design §6.2). `basis` / `executor` / `reviewer` /
// `approvalRecord` may be null when the handoff itself failed validation;
// `report` is null when `commit` never returned one. `receiptProof` is
// always null: the operator's report does not return the signed activate
// record, so the runner cannot know its proof and must not invent one.
export function buildCutoverRunRecord({lockPath, pid, handoffSha256, basis, report, receiptProof = null, signedKind = 'activate', executor, reviewer, approvalRecord, executedAt, gates, outcome}) {
  return {
    version: CUTOVER_RUN_RECORD_VERSION,
    lockPath,
    pid: pid ?? null,
    handoffSha256: handoffSha256 ?? null,
    basis: basis ?? null,
    report: report ?? null,
    receiptProof: receiptProof ?? null,
    signedKind,
    executor: executor ?? null,
    reviewer: reviewer ?? null,
    approver: 'Yi',
    approvalRecord: approvalRecord ?? null,
    executedAt,
    gates: [...gates],
    outcome,
  };
}

// Runs one cutover. Returns (never throws for a gate refusal):
//   {status, report, record, gates}
// `status` is 'activated', another operator report status, 'dry-run',
// 'commit_threw', or 'refused:<code>'. `report` is the operator report or
// null. `record` is the run record (null only for dry-run). `gates` lists
// the gates passed, in order: handoff, transport, lock, window, source,
// target. `confirm` (default false) is the human `--yes`: without it the
// run stops after the read-side gates and returns the dry-run plan.
export async function runC1Cutover({handoff, source, target, session, adapter, lockPath = CUTOVER_OPERATOR_LOCK_PATH, nowMs = Date.now, diagnose = () => {}, pid = null, handoffSha256 = null, confirm = false} = {}) {
  const gates = [];
  const at = () => new Date(nowMs()).toISOString();
  const person = h => ({executor: h?.executor ?? null, reviewer: h?.reviewer ?? null, approvalRecord: h?.approvalRecord ?? null});
  const refused = (code, valid) => {
    const outcome = `refused:${code}`;
    diagnose({code, intent: valid?.basis?.intent, target: valid?.basis?.target, where: 'runC1Cutover', status: 'refused'});
    return {status: outcome, report: null,
      record: buildCutoverRunRecord({lockPath, pid, handoffSha256, basis: valid?.basis ?? null, report: null,
        ...person(valid), executedAt: at(), gates, outcome}),
      gates: [...gates]};
  };
  const pass = name => {
    gates.push(name);
    diagnose({code: 'c1_cutover_gate_passed', gate: name, intent: handoff?.basis?.intent, target: handoff?.basis?.target, where: 'runC1Cutover', status: 'passed'});
  };

  // Gate 1: handoff.
  let valid;
  try {
    valid = validateCutoverHandoff(handoff);
  } catch {
    return refused(CUTOVER_CODES.handoffInvalid, null);
  }
  pass('handoff');
  const {basis, reports} = valid;
  const pinned = valid.pinned;

  // Gate 2: injected dependencies. A missing write transport stops here,
  // before any lock is taken or any live state is read (design §7).
  const sourceOk = source && typeof source.state === 'function' && typeof source.signCurrent === 'function' &&
    typeof source.coordinator?.switchToD1 === 'function';
  if (!sourceOk) return refused(CUTOVER_CODES.sourceUnbound, valid);
  const sessionOk = adapter != null ||
    (session && typeof session.query === 'function' && typeof session.batch === 'function');
  const targetOk = target && typeof target.read === 'function' && typeof target.apply === 'function';
  if (!targetOk || !sessionOk) return refused(CUTOVER_CODES.transportUnbound, valid);
  pass('transport');

  // Gate 3: lock state (pre-check only; the host lock's mkdir is atomic).
  let held;
  try {
    held = !!(await lstat(lockPath));
  } catch (e) {
    if (e?.code === 'ENOENT') held = false;
    else return refused(CUTOVER_CODES.lockUnreadable, valid);
  }
  if (held) return refused(CUTOVER_CODES.lockHeld, valid);
  pass('lock');

  // Gate 4: window.
  const t = nowMs();
  if (!isSafeInt(t) || t >= basis.expiresAt) return refused(CUTOVER_CODES.handoffInvalid, valid);
  pass('window');

  // Gate 5: source state (read-only view of the injected source).
  let src;
  try {
    src = source.state();
  } catch {
    return refused(CUTOVER_CODES.sourceNotFrozen, valid);
  }
  if (src?.phase !== 'FROZEN' || src?.epoch !== basis.frozenEpoch ||
    (typeof src?.authority === 'string' && src.authority !== 'BWH')) {
    return refused(CUTOVER_CODES.sourceNotFrozen, valid);
  }
  pass('source');

  // Gate 6: target read. Only what `target.read` returns is checked here
  // (verified + phase/authority/epoch/acceptedEpoch/eventCount/proofs).
  // The `basis` hash comparison lives inside the adapter's `verifyTarget`
  // (step 4), which runs in `commit`; `read()` does not return `basis`.
  let x;
  try {
    x = await target.read(basis.intent);
  } catch {
    return refused(CUTOVER_CODES.targetNotFrozenOrWrong, valid);
  }
  if (x?.verified !== true || x?.target !== pinned.target || x?.version !== pinned.version ||
    x?.intent !== basis.intent || x?.phase !== 'FROZEN' || x?.authority !== 'BWH' ||
    x?.epoch !== basis.frozenEpoch || x?.acceptedEpoch !== 0 || x?.eventCount !== 1 ||
    x?.activationProof != null || x?.abortProof != null ||
    typeof x?.prepareProof !== 'string' || !HEX64.test(x.prepareProof)) {
    return refused(CUTOVER_CODES.targetNotFrozenOrWrong, valid);
  }
  pass('target');

  // Gate 7: human confirmation. Without it this is a dry run: gates are
  // reported, nothing is locked, nothing is constructed, `commit` is never
  // called, and no record is written.
  if (!confirm) {
    diagnose({code: 'c1_cutover_dry_run', intent: basis.intent, target: basis.target, where: 'runC1Cutover', status: 'dry-run'});
    return {status: 'dry-run', report: null, record: null, gates: [...gates]};
  }

  // Gate 8: construct (host lock + operator + factory) and call `commit`
  // exactly once. The factory's `pinned` needs `intent`, which the
  // handoff's `pinned` does not carry; the operator's `pinned` is the
  // handoff's as-is. One shared millisecond clock feeds both: the operator
  // takes the ms function, the factory a Date derived from it (design §4.5).
  const adapterPinned = Object.freeze({...pinned, intent: basis.intent});
  let report;
  try {
    const readFinalDelta = createD1ReadFinalDelta({
      destination: valid.destination, map: valid.map, baseline: valid.baseline, frozenSource: valid.frozenSource,
      ...(adapter != null ? {adapter} : {session}),
      pinned: adapterPinned, now: () => new Date(nowMs()),
    });
    const operator = createC1OperatorWithHostLock({
      lockPath, mode: 'remote-d1', source, target, pinned, now: nowMs, readFinalDelta, diagnose,
    });
    report = await operator.commit(basis, {...reports, handover: valid.handover});
  } catch (e) {
    // A lock error at acquisition time is a refusal, not a commit failure:
    // the lock belongs to another holder (or its parent is unusable) and
    // this run took nothing. Anything else thrown around `commit` is an
    // unknown outcome: the lock stays held by the host-lock wrapper and the
    // record says so. The thrown error object is never logged or recorded.
    if (typeof e?.code === 'string' && e.code.startsWith('c1_lock_')) return refused(e.code, valid);
    diagnose({code: CUTOVER_CODES.commitThrew, intent: basis.intent, target: basis.target, where: 'runC1Cutover', status: 'unknown'});
    return {status: 'commit_threw', report: null,
      record: buildCutoverRunRecord({lockPath, pid, handoffSha256, basis, report: null,
        ...person(valid), executedAt: at(), gates, outcome: 'commit_threw'}),
      gates: [...gates]};
  }
  diagnose({code: 'c1_cutover_commit_report', intent: basis.intent, target: basis.target, where: 'runC1Cutover', status: report?.status ?? 'unknown'});
  return {status: report?.status ?? 'commit_threw', report,
    record: buildCutoverRunRecord({lockPath, pid, handoffSha256, basis, report,
      ...person(valid), executedAt: at(), gates, outcome: report?.status ?? 'commit_threw'}),
    gates: [...gates]};
}
