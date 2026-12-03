// G2 double checkpoints (PR-5) — V-5 freeze-HWM gate tests.
//
// Covers G2 §5 cases T-01–T-15 on the c1 coordinator (the side that
// owns check #1 via the drain handoff and whose evidence is
// `v5-prepare` / evidenceKind `c1`). The master coordinator's check #2
// path is the same code with evidenceKind `master`; its success path
// is covered by the updated d1-card9-freeze-drain-coordinator tests.
//
// G3 regression mapping (fl004-work/g3-test-evidence-regression.md §3):
//   R-1  -> T-01 (normal round passes, gateRefs cite the evidence)
//   R-2  -> T-02 (write after T1 refuses at check #1's core)
//   R-3  -> existing A2 freeze tests (frozen write lock), not repeated here
//   R-4a -> T-12 (journal outlet A: journal rows are NOT excluded)
//   R-4b -> NOT TESTED: no-`updated_at` table content change is
//           undecided in the implementation plan §5. No test asserts
//           either outcome (content-summary vs accept-blind-spot).
//   R-5  -> T-03 (write between prepare and T2 refuses, rolls back)
//   R-6  -> T-10 (refusal atomicity: phase/epoch/log/tip unchanged)
//   R-7  -> T-06 (cross-round reuse refuses round_mismatch)
//   R-8  -> T-04 (forged all-pass report + drifted HWM refuses;
//           this was the known-failing case before the gate landed)
//   R-9  -> T-03/T-04 (verify-then-write-then-T2 refuses); the
//           control-plane-only log append sub-case is T-01 (the
//           coordinator log itself is written by freeze and the
//           switch still passes, so log tables are HWM-excluded)
//   R-10 -> T-10 (no partial state after refusal)
//   R-11 -> the updated c1-drain-bound-handoff-integration fixture
//           (full chain with real V-5 evidence), not repeated here
//
// All fixtures are synthetic (s2s- prefix). No production data, no
// real credential material, no network, no E4/D1 calls.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";

import {
  ensureWriterAuthority as ensureAgentWriterAuthority,
  readWriterAuthority as readAgentWriterAuthority,
} from "../services/platform/c1-agent-writer-authority.mjs";
import {
  buildFreezeReceipt as buildC1FreezeReceipt,
  canonicalJson,
  readHighWaterMark as readAgentHighWaterMark,
  verifyV5FreezeHwm,
} from "../services/platform/c1/writer-freeze-receipt.mjs";
import {
  buildWriteLockReceipt,
  buildSchedulerQuiescenceReceipt,
  buildCallbackDrainReceipt,
  buildHwmCompletenessReceipt,
  buildFreezeReadinessBundle,
  SCHEDULER_JOBS,
  UNFENCED_WRITER_BASELINE,
} from "../services/platform/d1-stage2-freeze-drain.mjs";
import {
  ensureCredentialVersionTracking,
  buildCredentialVersionManifest,
} from "../services/platform/d1-stage2-credential-reconciliation.mjs";
import { SNAPSHOT_FIXTURE_DDL } from "../services/platform/d1-stage2-source-manifest.mjs";
import { ensureDeltaJournal, appendDeltaEntries } from "../services/platform/d1-card8-delta-journal.mjs";
import {
  FREEZE_DRAIN_COORDINATOR_VERSION,
  FREEZE_DRAIN_TRANSITIONS,
  VERIFICATION_CHECK_IDS,
  buildSnapshotGateManifest,
  buildWriterCoverageMatrix,
  createDrainTracker,
  buildDeltaCatchupReport,
  buildTwoSidedVerificationReport,
  createFreezeDrainCoordinator,
} from "../services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";

const SNAPSHOT = "s2s-card9-v5-gate-001";
const CHECKPOINT = "s2s-checkpoint-v5-001";

function makeClock(t) {
  let nowMs = Date.parse("2026-11-21T00:00:00.000Z");
  const now = () => new Date(nowMs);
  return { now, advance(ms) { nowMs += ms; } };
}

function seedCredentialRow(db, { requestId, channelRef, credentialRef }) {
  db.prepare(`insert into platform_portal_edge_credentials (request_id, edge_channel_ref, edge_credential_ref, edge_material_digest, ordinal) values (?, ?, ?, ?, ?)`).run(
    requestId, channelRef, credentialRef, "sha256:s2s-synthetic-material", 0,
  );
}

function makeDb(t) {
  const db = new Database(":memory:");
  t.after(() => { if (db.open) db.close(); });
  db.exec(`create table s2s_items (id integer primary key, value text not null, updated_at text not null);
    create table s2s_notes (id integer primary key, body text not null);`);
  db.prepare("insert into s2s_items (id, value, updated_at) values (1, 'a', '2026-11-21T00:00:00.000Z'), (2, 'b', '2026-11-21T00:01:00.000Z')").run();
  db.prepare("insert into s2s_notes (id, body) values (1, 'n')").run();
  db.exec(SNAPSHOT_FIXTURE_DDL.platform_portal_edge_credentials);
  ensureCredentialVersionTracking(db);
  seedCredentialRow(db, { requestId: "s2s-request-001", channelRef: "s2s-channel-a", credentialRef: "s2s-cred-001" });
  seedCredentialRow(db, { requestId: "s2s-request-002", channelRef: "s2s-channel-a", credentialRef: "s2s-cred-002" });
  ensureAgentWriterAuthority(db);
  return db;
}

function makeCoordinator(t) {
  const clock = makeClock(t);
  const db = makeDb(t);
  const coordinator = createFreezeDrainCoordinator(db, { snapshotId: SNAPSHOT, now: clock.now });
  return { db, coordinator, clock };
}

function buildBundle(db) {
  ensureDeltaJournal(db);
  // The c1 coordinator reads the Agent authority table, so the bundle's
  // write-lock receipt is the c1 receipt (same shape as the G1-T7 c1 case).
  const writeLock = {
    kind: "write-lock",
    snapshotId: SNAPSHOT,
    receipt: buildC1FreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] }),
    doesNotProve: [],
  };
  const schedulerQuiescence = buildSchedulerQuiescenceReceipt({
    snapshotId: SNAPSHOT,
    evidence: Object.fromEntries(SCHEDULER_JOBS.map((job) => [job.id, true])),
  });
  const callbackDrain = buildCallbackDrainReceipt({ snapshotId: SNAPSHOT, callbacks: [] });
  const hwmCompleteness = buildHwmCompletenessReceipt({
    snapshotId: SNAPSHOT,
    highWaterMark: { seq: 7, snapshotId: SNAPSHOT },
    manifestSeq: 7,
    rowCounts: { s2s_items: 2 },
  });
  return buildFreezeReadinessBundle({
    snapshotId: SNAPSHOT, writeLock, schedulerQuiescence, callbackDrain, hwmCompleteness,
    credentialManifestHash: buildCredentialVersionManifest(db, { snapshotId: SNAPSHOT }).manifestHash,
  });
}

const FENCED_REF = "decisions/D3_28_ITEMS_DISPOSITION_R7_2026-11-24.md (R7-approved writer dispositions)";
function closedCoverage() {
  const fenced = Object.fromEntries(
    UNFENCED_WRITER_BASELINE.map((entry) => entry.id).filter((id) => id !== "U-F17").map((id) => [id, FENCED_REF]),
  );
  return buildWriterCoverageMatrix({ fenced });
}

function drainedTracker(clock) {
  const tracker = createDrainTracker({ timeoutMs: 60000, now: clock.now });
  tracker.registerWrite("s2s-tx-1");
  tracker.registerCallback("s2s-cb-1");
  tracker.settleWrite("s2s-tx-1");
  tracker.settleCallback("s2s-cb-1");
  tracker.markSchedulerQuiesced();
  tracker.recordHwmObservation({ rowCounts: { s2s_items: 2 }, maxUpdatedAt: { s2s_items: "2026-11-21T00:01:00.000Z" } });
  tracker.recordHwmObservation({ rowCounts: { s2s_items: 2 }, maxUpdatedAt: { s2s_items: "2026-11-21T00:01:00.000Z" } });
  return tracker;
}

function freezeHappy(t) {
  const { db, coordinator, clock } = makeCoordinator(t);
  const result = coordinator.freeze({
    readinessBundle: buildBundle(db),
    coverageMatrix: closedCoverage(),
    drainTracker: drainedTracker(clock),
    checkpointId: CHECKPOINT,
  });
  return { db, coordinator, clock, result };
}

function passingVerification(freezeReceiptDigest, snapshotId = SNAPSHOT, manifestDigest, v5Detail) {
  return buildTwoSidedVerificationReport({
    snapshotId,
    context: freezeReceiptDigest ? { kind: "freeze-switch", freezeReceiptDigest, manifestDigest } : null,
    checks: Object.fromEntries(VERIFICATION_CHECK_IDS.map((id) => [id, { passed: true, detail: id === "V-5" && v5Detail ? v5Detail : `synthetic ${id}` }])),
  });
}

function appliedDelta(freezeReceiptDigest, snapshotId = SNAPSHOT, manifestDigest) {
  return buildDeltaCatchupReport({
    snapshotId,
    freezeReceiptDigest,
    manifestDigest,
    items: [{ table: "s2s_items", pk: "2", disposition: "applied" }],
  });
}

function bindFrozenSnapshot(ctx) {
  const { db, coordinator, result } = ctx;
  const schedulerQuiescence = buildSchedulerQuiescenceReceipt({
    snapshotId: SNAPSHOT,
    evidence: Object.fromEntries(SCHEDULER_JOBS.map((job) => [job.id, true])),
  });
  const callbackDrain = buildCallbackDrainReceipt({ snapshotId: SNAPSHOT, callbacks: [] });
  const instruction = coordinator.issueSnapshotGateInstruction({
    freezeReceipt: result.freezeReceipt,
    schedulerQuiescence,
    callbackDrain,
    operator: "s2s-operator-001",
    windowStart: "2026-11-21T00:05:00.000Z",
    windowEnd: "2026-11-21T00:10:00.000Z",
  });
  const manifest = buildSnapshotGateManifest({
    snapshotId: SNAPSHOT,
    checkpointId: CHECKPOINT,
    freezeReceiptDigest: result.freezeReceipt.receiptDigest,
    basename: "s2s-snapshot.sqlite",
    sha256: "a".repeat(64),
    byteCount: 4096,
    createdAt: "2026-11-21T00:05:00.000Z",
    quickCheck: true,
    foreignKeys: true,
    schemaVersion: 1,
    journalMode: "delete",
  });
  return coordinator.bindSnapshotManifest({
    instruction,
    manifest,
    acceptance: { quickCheck: true, foreignKeys: true },
  });
}

// G2 check #1/#2 shared primitive, c1 side: the caller has no basis and
// no drain gate here, so intent/drainDigest are null — never invented.
// The evidence is the early observation; check #2 re-reads in-transaction.
function prepareEvidence(ctx) {
  const { evidence } = verifyV5FreezeHwm(ctx.db, {
    snapshotId: SNAPSHOT,
    freezeReceipt: ctx.result.freezeReceipt,
    frozenEpoch: readAgentWriterAuthority(ctx.db).epoch,
    intent: null,
    drainDigest: null,
    observedBy: "v5-prepare",
    evidenceKind: "c1",
    now: ctx.clock.now,
  });
  return evidence;
}

function switchArgs(ctx, manifestDigest, v5DetailOverride) {
  const digest = ctx.result.freezeReceipt.receiptDigest;
  const evidence = prepareEvidence(ctx);
  return {
    deltaReport: appliedDelta(digest, SNAPSHOT, manifestDigest),
    verificationReport: passingVerification(digest, SNAPSHOT, manifestDigest, v5DetailOverride ?? `v5:${evidence.evidenceDigest}`),
    c1ApprovalRef: "s2s-c1-approval-001",
    handover: { verifiedBy: "s2s-reviewer-001", verifiedAt: "2026-11-21T00:05:00.000Z", receiptRef: "s2s-handover-001" },
    freezeReceipt: ctx.result.freezeReceipt,
    v5PrepareEvidence: evidence,
  };
}

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return null;
}

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

// --- T-01: normal round ----------------------------------------------------

test("T-01 normal round passes and T2 gateRefs cite the V-5 evidence (R-1, R-9 log sub-case)", (t) => {
  const ctx = freezeHappy(t);
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  const evidence = prepareEvidence(ctx);
  const switched = ctx.coordinator.switchToD1({
    ...switchArgs(ctx, manifestDigest),
    // switchArgs mints its own evidence; reuse the one computed here so
    // the gateRefs assertion below is against this exact evidence.
    v5PrepareEvidence: evidence,
    verificationReport: passingVerification(ctx.result.freezeReceipt.receiptDigest, SNAPSHOT, manifestDigest, `v5:${evidence.evidenceDigest}`),
  });
  assert.deepEqual([switched.authority.phase, switched.authority.epoch], ["D1_ACTIVE", 3]);
  assert.equal(switched.coordinatorReceipt.gateRefs.v5PrepareEvidenceDigest, evidence.evidenceDigest);
  // The commit gate's in-transaction re-read HWM is the live HWM (no
  // writes since T1), so its digest must equal the digest of the
  // current HWM — the gateRefs cite the real re-read, not the evidence.
  assert.equal(
    switched.coordinatorReceipt.gateRefs.v5CommitHwmDigest,
    sha256Hex(canonicalJson(readAgentHighWaterMark(ctx.db))),
  );
});

// --- T-02: write after T1 --------------------------------------------------

test("T-02 a business write after T1 makes verifyV5FreezeHwm refuse with freeze_v5_hwm_mismatch (R-2)", (t) => {
  const ctx = freezeHappy(t);
  ctx.db.prepare("insert into s2s_notes (id, body) values (2, 'late')").run();
  assert.equal(codeOf(() => verifyV5FreezeHwm(ctx.db, {
    snapshotId: SNAPSHOT,
    freezeReceipt: ctx.result.freezeReceipt,
    frozenEpoch: readAgentWriterAuthority(ctx.db).epoch,
    intent: null,
    drainDigest: null,
    observedBy: "v5-prepare",
    evidenceKind: "c1",
    now: ctx.clock.now,
  })), "freeze_v5_hwm_mismatch");
});

// --- T-03 / T-04: write between prepare and T2 ----------------------------

test("T-03 a write between prepare and T2 refuses the switch and rolls back (R-5)", (t) => {
  const ctx = freezeHappy(t);
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  const args = switchArgs(ctx, manifestDigest);
  ctx.db.prepare("insert into s2s_notes (id, body) values (2, 'late')").run();
  const logBefore = ctx.coordinator.readLog().length;
  assert.equal(codeOf(() => ctx.coordinator.switchToD1(args)), "freeze_v5_hwm_mismatch");
  assert.deepEqual([readAgentWriterAuthority(ctx.db).phase, readAgentWriterAuthority(ctx.db).epoch], ["FROZEN", 2]);
  assert.equal(ctx.coordinator.readLog().length, logBefore);
});

test("T-04 a forged all-pass report still refuses when the HWM drifted (R-8, known-failing before the gate)", (t) => {
  const ctx = freezeHappy(t);
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  // The report is fully self-consistent: every check passes and V-5
  // cites the exact evidence digest. Only the live HWM moved.
  const args = switchArgs(ctx, manifestDigest);
  ctx.db.prepare("insert into s2s_items (id, value, updated_at) values (3, 'c', '2026-11-21T00:02:00.000Z')").run();
  assert.equal(codeOf(() => ctx.coordinator.switchToD1(args)), "freeze_v5_hwm_mismatch");
  assert.deepEqual([readAgentWriterAuthority(ctx.db).phase, readAgentWriterAuthority(ctx.db).epoch], ["FROZEN", 2]);
});

// --- T-05: receipt definition ----------------------------------------------

test("T-05 a v1, missing-marker, or unknown-definition receipt refuses with freeze_v5_hwm_definition_mismatch", (t) => {
  const ctx = freezeHappy(t);
  const base = ctx.result.freezeReceipt;
  for (const definition of ["hwm-v1", "hwm-v9", undefined]) {
    const { receiptDigest, ...unsigned } = base;
    const tampered = { ...unsigned, hwmDefinition: definition };
    // Recompute the digest so the ONLY defect is the definition: the
    // receipt is otherwise internally valid.
    tampered.receiptDigest = sha256Hex(canonicalJson(tampered));
    assert.equal(codeOf(() => verifyV5FreezeHwm(ctx.db, {
      snapshotId: SNAPSHOT,
      freezeReceipt: tampered,
      frozenEpoch: readAgentWriterAuthority(ctx.db).epoch,
      intent: null,
      drainDigest: null,
      observedBy: "v5-prepare",
      evidenceKind: "c1",
      now: ctx.clock.now,
    })), "freeze_v5_hwm_definition_mismatch");
  }
});

// --- T-06: cross-round reuse -----------------------------------------------

test("T-06 reusing the previous round's receipt and evidence refuses with freeze_v5_round_mismatch (R-7)", (t) => {
  const first = freezeHappy(t);
  const oldReceipt = first.result.freezeReceipt;
  const oldEvidence = prepareEvidence(first);
  // T5 out of round 1, then freeze round 2: the frozen epoch is now 4
  // and the new receipt records epoch 3.
  first.coordinator.unfreeze({ reason: "synthetic", voidedFreezeReceiptRef: oldReceipt.receiptDigest });
  const second = {
    ...first,
    result: first.coordinator.freeze({
      readinessBundle: buildBundle(first.db),
      coverageMatrix: closedCoverage(),
      drainTracker: drainedTracker(first.clock),
      checkpointId: CHECKPOINT,
    }),
  };
  assert.equal(readAgentWriterAuthority(second.db).epoch, 4);
  const { manifestDigest } = bindFrozenSnapshot(second);
  const digest = second.result.freezeReceipt.receiptDigest;
  // The report is built for the NEW round and cites the OLD evidence
  // digest, so the only defect is the round binding.
  assert.equal(codeOf(() => second.coordinator.switchToD1({
    deltaReport: appliedDelta(digest, SNAPSHOT, manifestDigest),
    verificationReport: passingVerification(digest, SNAPSHOT, manifestDigest, `v5:${oldEvidence.evidenceDigest}`),
    c1ApprovalRef: "s2s-c1-approval-001",
    handover: { verifiedBy: "s2s-reviewer-001", verifiedAt: "2026-11-21T00:05:00.000Z", receiptRef: "s2s-handover-001" },
    freezeReceipt: oldReceipt,
    v5PrepareEvidence: oldEvidence,
  })), "freeze_v5_round_mismatch");
});

// --- T-07: stale evidence --------------------------------------------------

test("T-07 stale evidence refuses with freeze_v5_evidence_stale", (t) => {
  const ctx = freezeHappy(t);
  const base = {
    snapshotId: SNAPSHOT,
    freezeReceipt: ctx.result.freezeReceipt,
    frozenEpoch: readAgentWriterAuthority(ctx.db).epoch,
    intent: null,
    drainDigest: null,
    observedBy: "v5-prepare",
    evidenceKind: "c1",
  };
  // (a) observed before the receipt was even issued.
  assert.equal(codeOf(() => verifyV5FreezeHwm(ctx.db, {
    ...base,
    now: () => new Date("2026-11-20T00:00:00.000Z"),
  })), "freeze_v5_evidence_stale");
  // (b) observed at/after the basis expiry.
  assert.equal(codeOf(() => verifyV5FreezeHwm(ctx.db, {
    ...base,
    now: ctx.clock.now,
    expiresAt: Date.parse("2026-11-21T00:00:00.000Z"),
  })), "freeze_v5_evidence_stale");
});

// --- T-08: missing inputs ---------------------------------------------------

test("T-08 missing freezeReceipt or evidence refuses with receipt_unavailable / evidence_missing", (t) => {
  const ctx = freezeHappy(t);
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  const args = switchArgs(ctx, manifestDigest);
  const { freezeReceipt, ...withoutReceipt } = args;
  assert.equal(codeOf(() => ctx.coordinator.switchToD1(withoutReceipt)), "freeze_v5_receipt_unavailable");
  const { v5PrepareEvidence, ...withoutEvidence } = args;
  assert.equal(codeOf(() => ctx.coordinator.switchToD1(withoutEvidence)), "freeze_v5_evidence_missing");
});

// --- T-09: report / receipt mismatch ----------------------------------------

test("T-09 a report whose V-5 detail is not the evidence digest refuses with freeze_v5_report_mismatch", (t) => {
  const ctx = freezeHappy(t);
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  const args = switchArgs(ctx, manifestDigest, `v5:${"f".repeat(64)}`);
  assert.equal(codeOf(() => ctx.coordinator.switchToD1(args)), "freeze_v5_report_mismatch");
});

test("T-09b a receipt whose HWM was tampered with refuses with freeze_v5_receipt_invalid", (t) => {
  const ctx = freezeHappy(t);
  const tampered = structuredClone(ctx.result.freezeReceipt);
  tampered.highWaterMark.tables[0].rowCount += 1;
  assert.equal(codeOf(() => verifyV5FreezeHwm(ctx.db, {
    snapshotId: SNAPSHOT,
    freezeReceipt: tampered,
    frozenEpoch: readAgentWriterAuthority(ctx.db).epoch,
    intent: null,
    drainDigest: null,
    observedBy: "v5-prepare",
    evidenceKind: "c1",
    now: ctx.clock.now,
  })), "freeze_v5_receipt_invalid");
});

// --- T-10: refusal atomicity -------------------------------------------------

test("T-10 a refused switch leaves phase, epoch, log, and authority tip unchanged (R-6, R-10)", (t) => {
  const ctx = freezeHappy(t);
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  const args = switchArgs(ctx, manifestDigest);
  const authorityBefore = readAgentWriterAuthority(ctx.db);
  const logBefore = ctx.coordinator.readLog().length;
  ctx.db.prepare("insert into s2s_notes (id, body) values (2, 'late')").run();
  assert.equal(codeOf(() => ctx.coordinator.switchToD1(args)), "freeze_v5_hwm_mismatch");
  assert.deepEqual(readAgentWriterAuthority(ctx.db), authorityBefore);
  assert.equal(ctx.coordinator.readLog().length, logBefore);
  // A second attempt with the same args still refuses the same way:
  // the refusal wrote no partial state, and the T1 receipt is stale
  // relative to the drifted db. (Fresh evidence cannot be minted on
  // the drifted db at all — minting itself verifies against the T1
  // receipt — so the retry reuses the same args.)
  assert.equal(codeOf(() => ctx.coordinator.switchToD1(args)), "freeze_v5_hwm_mismatch");
  assert.deepEqual(readAgentWriterAuthority(ctx.db), authorityBefore);
  assert.equal(ctx.coordinator.readLog().length, logBefore);
});

// --- T-12: journal outlet -----------------------------------------------------

test("T-12 a journal append after T1 refuses with freeze_v5_hwm_mismatch (R-4a, outlet A: journal NOT excluded)", (t) => {
  const ctx = freezeHappy(t);
  appendDeltaEntries(ctx.db, {
    snapshotId: SNAPSHOT,
    entries: [{ table: "s2s_items", pk: "3", kind: "insert" }],
    now: ctx.clock.now,
  });
  assert.equal(codeOf(() => verifyV5FreezeHwm(ctx.db, {
    snapshotId: SNAPSHOT,
    freezeReceipt: ctx.result.freezeReceipt,
    frozenEpoch: readAgentWriterAuthority(ctx.db).epoch,
    intent: null,
    drainDigest: null,
    observedBy: "v5-prepare",
    evidenceKind: "c1",
    now: ctx.clock.now,
  })), "freeze_v5_hwm_mismatch");
});

// --- T-14: refusal then T5 ------------------------------------------------------

test("T-14 a refused switch still allows T5", (t) => {
  const ctx = freezeHappy(t);
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  const args = switchArgs(ctx, manifestDigest);
  ctx.db.prepare("insert into s2s_notes (id, body) values (2, 'late')").run();
  assert.equal(codeOf(() => ctx.coordinator.switchToD1(args)), "freeze_v5_hwm_mismatch");
  const unfrozen = ctx.coordinator.unfreeze({ reason: "synthetic", voidedFreezeReceiptRef: ctx.result.freezeReceipt.receiptDigest });
  assert.deepEqual([unfrozen.authority.phase, unfrozen.authority.epoch], ["BWH_ACTIVE", 3]);
});

// --- T-15: refusal / void rows excluded ------------------------------------------

test("T-15 gate refusal and void rows are excluded from the HWM: verifyV5FreezeHwm still passes", (t) => {
  const ctx = freezeHappy(t);
  // Refusal: a scheduler receipt with one job not quiesced writes a
  // refusal row to the snapshot-gate log.
  const scheduler = buildSchedulerQuiescenceReceipt({
    snapshotId: SNAPSHOT,
    evidence: Object.fromEntries(SCHEDULER_JOBS.map((job) => [job.id, true])),
  });
  scheduler.jobs.find((job) => job.id === "W-116").quiesced = false;
  assert.throws(() => ctx.coordinator.issueSnapshotGateInstruction({
    freezeReceipt: ctx.result.freezeReceipt,
    schedulerQuiescence: scheduler,
    callbackDrain: buildCallbackDrainReceipt({ snapshotId: SNAPSHOT, callbacks: [] }),
    operator: "s2s-operator-001",
    windowStart: "2026-11-21T00:05:00.000Z",
    windowEnd: "2026-11-21T00:10:00.000Z",
  }), { code: "freeze_snapshot_gate_refused" });
  // Void: bind a manifest, then void it — the void row is excluded too.
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  ctx.coordinator.voidSnapshotManifest({ snapshotId: SNAPSHOT, manifestDigest, reason: "s2s-v5-t15" });
  const { passed } = verifyV5FreezeHwm(ctx.db, {
    snapshotId: SNAPSHOT,
    freezeReceipt: ctx.result.freezeReceipt,
    frozenEpoch: readAgentWriterAuthority(ctx.db).epoch,
    intent: null,
    drainDigest: null,
    observedBy: "v5-prepare",
    evidenceKind: "c1",
    now: ctx.clock.now,
  });
  assert.equal(passed, true);
});

// --- Check #3 (PR-6): R1 third checkpoint, c1 side -------------------------
// H1 §10 R-01–R-15 on the c1 coordinator (evidenceKind "c1",
// observedBy "v5-r1"). The master side mirrors these in
// d1-card9-freeze-drain-coordinator.test.mjs. R-12 (credential
// rotation blind spot) and R-13 (D1-side reverify) are NOT covered:
// the manifest re-check落点 (H1-11) and the D1-side fencing carrier
// (H1-10) are still undetermined, so no code in this PR claims them.

function recoveryVerification(trigger, epoch, recoveryReceiptDigest, v5Detail) {
  return buildTwoSidedVerificationReport({
    snapshotId: SNAPSHOT,
    checks: Object.fromEntries(VERIFICATION_CHECK_IDS.map((id) => [id, { passed: true, detail: id === "V-5" && v5Detail ? v5Detail : `synthetic ${id}` }])),
    context: { kind: "recovery-resume", epoch, trigger, recoveryReceiptDigest },
  });
}

// G2 check #3 (PR-6): the caller's R1 observation. frozenEpoch is
// the FROZEN epoch (B4-F1): receipt.epoch + 1, never the live
// RECOVERY epoch. intent/drainDigest are null here (no basis/drain
// gate on this path) — never invented.
function r1Evidence(ctx) {
  const { evidence } = verifyV5FreezeHwm(ctx.db, {
    snapshotId: SNAPSHOT,
    freezeReceipt: ctx.result.freezeReceipt,
    frozenEpoch: ctx.result.freezeReceipt.epoch + 1,
    intent: null,
    drainDigest: null,
    observedBy: "v5-r1",
    evidenceKind: "c1",
    now: ctx.clock.now,
  });
  return evidence;
}

function driveToD1(t) {
  const ctx = freezeHappy(t);
  const { manifestDigest } = bindFrozenSnapshot(ctx);
  const switched = ctx.coordinator.switchToD1(switchArgs(ctx, manifestDigest));
  return { ...ctx, switched };
}

function driveToRecovery(t, trigger = "post-switch-mismatch") {
  const ctx = driveToD1(t);
  const { coordinatorReceipt: recovery } = ctx.coordinator.enterRecovery({ trigger });
  return { ...ctx, recovery };
}

function resumeArgsWith(ctx, recovery, evidence, trigger = "post-switch-mismatch") {
  return {
    reverificationReport: recoveryVerification(trigger, recovery.toEpoch, recovery.receiptDigest, `v5:${evidence.evidenceDigest}`),
    freezeReceipt: ctx.result.freezeReceipt,
    v5R1Evidence: evidence,
  };
}

function assertC1R1Rejection(rejection, evidence) {
  assert.equal(rejection.code, "freeze_v5_hwm_mismatch");
  assert.deepEqual(rejection.detail, {
    tableDiffs: [{ table: "s2s_notes", receiptRowCount: 1, freshRowCount: 2, rowCountDiff: 1 }],
    totalRowsDiff: 1,
  });
  assert.equal(rejection.observedBy, "v5-r1");
  assert.match(rejection.freshHwmDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(rejection.freshHwmDigest, evidence.freshHwmDigest);
  assert.equal(rejection.receiptHwmDigest, evidence.receiptHwmDigest);
  assert.equal(rejection.observedAtIso, new Date(rejection.observedAt).toISOString());
}

test("PR6-R-01 normal round: R1 passes on the c1 side and gateRefs cite the v5-r1 evidence", (t) => {
  const { recovery, ...ctx } = driveToRecovery(t);
  const evidence = r1Evidence(ctx);
  const resumed = ctx.coordinator.resumeToD1(resumeArgsWith(ctx, recovery, evidence));
  assert.deepEqual([resumed.authority.phase, resumed.authority.epoch], ["D1_ACTIVE", 5]);
  assert.equal(resumed.transitionId, "R1");
  assert.equal(resumed.v5R1Evidence.observedBy, "v5-r1");
  assert.equal(resumed.v5R1Evidence.evidenceKind, "c1");
  assert.equal(resumed.v5R1Evidence.frozenEpoch, 2);
  assert.equal(resumed.coordinatorReceipt.gateRefs.v5R1EvidenceDigest, evidence.evidenceDigest);
  assert.equal(
    resumed.coordinatorReceipt.gateRefs.v5R1HwmDigest,
    sha256Hex(canonicalJson(readAgentHighWaterMark(ctx.db))),
  );
});

test("PR6-R-02/R-03 c1: a business write after T2, or during RECOVERY, makes check #3 refuse", (t) => {
  // D1_ACTIVE window (after T2, before T3).
  const first = driveToD1(t);
  const firstEvidence = r1Evidence(first);
  first.db.prepare("insert into s2s_notes (id, body) values (2, 'drift')").run();
  const firstRecovery = first.coordinator.enterRecovery({ trigger: "post-switch-mismatch" }).coordinatorReceipt;
  let rejection;
  try {
    first.coordinator.resumeToD1(resumeArgsWith(first, firstRecovery, firstEvidence));
    assert.fail("expected resumeToD1 to refuse");
  } catch (error) {
    rejection = error;
  }
  assertC1R1Rejection(rejection, firstEvidence);
  assert.deepEqual([readAgentWriterAuthority(first.db).phase, readAgentWriterAuthority(first.db).epoch], ["RECOVERY", 4]);
  assert.equal(first.coordinator.readLog().at(-1).transitionId, "T3");

  // RECOVERY window (after T3, before R1).
  const { recovery, ...second } = driveToRecovery(t);
  const secondEvidence = r1Evidence(second);
  second.db.prepare("insert into s2s_notes (id, body) values (2, 'drift')").run();
  try {
    second.coordinator.resumeToD1(resumeArgsWith(second, recovery, secondEvidence));
    assert.fail("expected resumeToD1 to refuse");
  } catch (error) {
    rejection = error;
  }
  assertC1R1Rejection(rejection, secondEvidence);
  assert.deepEqual([readAgentWriterAuthority(second.db).phase, readAgentWriterAuthority(second.db).epoch], ["RECOVERY", 4]);
  assert.equal(second.coordinator.readLog().at(-1).transitionId, "T3");
});

test("PR6-R-09 c1: a forged V-5 report citation refuses with freeze_v5_report_mismatch", (t) => {
  const { recovery, ...ctx } = driveToRecovery(t);
  const evidence = r1Evidence(ctx);
  const forged = recoveryVerification("post-switch-mismatch", recovery.toEpoch, recovery.receiptDigest, `v5:${"0".repeat(64)}`);
  assert.equal(
    codeOf(() => ctx.coordinator.resumeToD1({ reverificationReport: forged, freezeReceipt: ctx.result.freezeReceipt, v5R1Evidence: evidence })),
    "freeze_v5_report_mismatch",
  );
  assert.deepEqual([readAgentWriterAuthority(ctx.db).phase, readAgentWriterAuthority(ctx.db).epoch], ["RECOVERY", 4]);
});

test("PR6-R-14 c1: after a check #3 refusal, T4 and T5 stay unreachable; a repaired retry passes", (t) => {
  const { recovery, ...ctx } = driveToRecovery(t);
  const evidence = r1Evidence(ctx);
  ctx.db.prepare("insert into s2s_notes (id, body) values (2, 'drift')").run();
  assert.equal(codeOf(() => ctx.coordinator.resumeToD1(resumeArgsWith(ctx, recovery, evidence))), "freeze_v5_hwm_mismatch");
  assert.equal(codeOf(() => ctx.coordinator.returnToBwh()), "freeze_return_blocked");
  assert.equal(
    codeOf(() => ctx.coordinator.unfreeze({ reason: "synthetic", voidedFreezeReceiptRef: ctx.result.freezeReceipt.receiptDigest })),
    "freeze_coordinator_wrong_state",
  );
  assert.equal(codeOf(() => ctx.coordinator.enterRecovery({ trigger: "e4-unavailable" })), "freeze_coordinator_wrong_state");
  assert.deepEqual([readAgentWriterAuthority(ctx.db).phase, readAgentWriterAuthority(ctx.db).epoch], ["RECOVERY", 4]);
  ctx.db.prepare("delete from s2s_notes where id = 2").run();
  assert.equal(ctx.coordinator.resumeToD1({ ...resumeArgsWith(ctx, recovery, r1Evidence(ctx)) }).authority.phase, "D1_ACTIVE");
});

// --- PR-7: T6 single-use return transfer (G-6 option 2), c1 mirror ----
// Mirrors PR7-T6-01/02/04 on the c1 coordinator (agent authority table,
// agent coordinator log). The log-scan single-use rule across a second
// round is covered once, on the master side, in
// d1-card9-freeze-drain-coordinator.test.mjs (identical method body,
// verified by the twin diff); the D1 side of acceptance ⑤ is covered
// by d1-t6-authority-trigger.test.mjs.

function t6Evidence(overrides = {}) {
  return {
    yiApprovalRef: "s2s-yi-approval-t6-001",
    rejectionReceiptDigest: "c".repeat(64),
    differenceExplanationsDigest: "d".repeat(64),
    d1Disposition: "flip-to-bwh",
    credentialManifestDispositionRef: "s2s-credential-manifest-t6-001",
    ...overrides,
  };
}

test("PR7-T6-01 c1: return via T6 lands BWH_ACTIVE epoch 5 with the five gates in the log", (t) => {
  const { recovery, ...ctx } = driveToRecovery(t);
  const result = ctx.coordinator.returnToBwhViaT6(t6Evidence());
  assert.equal(result.transitionId, "T6");
  assert.deepEqual([result.authority.phase, result.authority.epoch], ["BWH_ACTIVE", 5]);
  const receipt = result.coordinatorReceipt;
  assert.equal(receipt.transitionId, "T6");
  assert.deepEqual([receipt.from, receipt.to, receipt.fromEpoch, receipt.toEpoch], ["RECOVERY", "BWH_ACTIVE", 4, 5]);
  assert.equal(receipt.gateRefs.yiApprovalRef, "s2s-yi-approval-t6-001");
  assert.equal(receipt.gateRefs.rejectionReceiptDigest, "c".repeat(64));
  assert.equal(receipt.gateRefs.differenceExplanationsDigest, "d".repeat(64));
  assert.equal(receipt.gateRefs.d1Disposition, "flip-to-bwh");
  assert.equal(receipt.gateRefs.credentialManifestDispositionRef, "s2s-credential-manifest-t6-001");
  assert.equal(receipt.gateRefs.recoveryEpoch, 4);
  assert.equal(receipt.gateRefs.recoveryReceiptDigest, recovery.receiptDigest);
  assert.deepEqual(ctx.coordinator.verifyLog(), { valid: true, entries: 4 });
  assert.deepEqual(ctx.coordinator.readLog().map((entry) => entry.transitionId), ["T1", "T2", "T3", "T6"]);
  assert.deepEqual([readAgentWriterAuthority(ctx.db).phase, readAgentWriterAuthority(ctx.db).epoch], ["BWH_ACTIVE", 5]);
});

test("PR7-T6-02 c1: T6 without any §3 gate is refused and the phase does not move", (t) => {
  const cases = [
    [{}, "yi-approval"],
    [t6Evidence({ yiApprovalRef: "" }), "yi-approval"],
    [t6Evidence({ rejectionReceiptDigest: "c".repeat(63) }), "rejection-receipt"],
    [t6Evidence({ differenceExplanationsDigest: "z".repeat(64) }), "difference-explanations"],
    [t6Evidence({ d1Disposition: "keep-recovery" }), "d1-disposition"],
    [t6Evidence({ credentialManifestDispositionRef: "" }), "credential-manifest-disposition"],
  ];
  for (const [evidence, gate] of cases) {
    const { db, coordinator } = driveToRecovery(t);
    assert.equal(codeOf(() => coordinator.returnToBwhViaT6(evidence)), "freeze_t6_gate_missing", `missing ${gate} must refuse`);
    assert.deepEqual([readAgentWriterAuthority(db).phase, readAgentWriterAuthority(db).epoch], ["RECOVERY", 4]);
    assert.equal(coordinator.readLog().length, 3);
    assert.equal(coordinator.readLog().at(-1).transitionId, "T3");
  }
});

test("PR7-T6-04 c1: a repeat T6 is refused by the phase check; T4 stays sealed in the table and in the method", (t) => {
  const t4 = FREEZE_DRAIN_TRANSITIONS.find((entry) => entry.id === "T4");
  assert.equal(t4.blocked, true);
  assert.deepEqual(t4.gates, ["reverse-reconciliation", "yi-approval"]);
  const t6 = FREEZE_DRAIN_TRANSITIONS.find((entry) => entry.id === "T6");
  assert.deepEqual([t6.from, t6.to], ["RECOVERY", "BWH_ACTIVE"]);
  assert.deepEqual(t6.gates, ["yi-approval", "rejection-receipt", "difference-explanations", "d1-disposition", "credential-manifest-disposition"]);
  const { db, coordinator } = driveToRecovery(t);
  assert.equal(codeOf(() => coordinator.returnToBwh()), "freeze_return_blocked");
  coordinator.returnToBwhViaT6(t6Evidence());
  assert.deepEqual([readAgentWriterAuthority(db).phase, readAgentWriterAuthority(db).epoch], ["BWH_ACTIVE", 5]);
  assert.equal(codeOf(() => coordinator.returnToBwhViaT6(t6Evidence())), "freeze_coordinator_wrong_state");
  assert.equal(codeOf(() => coordinator.returnToBwh()), "freeze_return_blocked");
  assert.deepEqual(coordinator.verifyLog(), { valid: true, entries: 4 });
});
