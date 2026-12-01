#!/usr/bin/env node
// C1 freeze entry (T07): the dedicated executable entry point for a C1
// Agent-only freeze (T1: BWH_ACTIVE -> FROZEN, Agent epoch +1).
//
// Agent-only path, end to end:
//   - authority: platform_agent_writer_authority (c1-agent-writer-authority.mjs)
//   - freeze receipt + high-water mark: server/services/platform/c1/writer-freeze-receipt.mjs
//     (C1 HWM definition: BOTH authority tables excluded)
//   - freeze execution: the C1 coordinator
//     (server/services/platform/c1/d1-card9-freeze-drain-coordinator.mjs,
//     log table d1_agent_freeze_drain_coordinator_log)
//   - credential manifest: d1-stage2-credential-reconciliation.mjs
//     (the N5 re-read the coordinator performs at T1)
//
// This entry NEVER imports or calls the admin freeze route
// (server/routes/admin-d1-freeze.mjs), the shared freeze executor
// (server/services/platform/d1-freeze-executor.mjs), the master
// coordinator, the master receipt module, or the shared/global
// authority module (single-writer-authority.mjs). A test asserts the
// source contains none of those paths, and the E2E test asserts the
// Agent log table is the one written (and the master log table never
// appears).
//
// HWM note (T07 §2.2): the shared buildWriteLockReceipt in
// d1-stage2-freeze-drain.mjs builds its receipt with the MASTER
// receipt module, whose HWM still includes platform_agent_writer_authority.
// The C1 coordinator builds the T1 receipt with the C1 receipt module,
// whose HWM excludes it — so a bundle built with the shared helper
// would always refuse at T1 with freeze_t1_hwm_moved on a database
// that carries an Agent authority row. Until the one-line master
// alignment lands (a separate PR, Yi to decide), this entry builds
// the bundle's write-lock receipt directly from the C1 receipt module
// (buildC1WriteLockReceipt below) and asserts the bundle HWM equals
// both of its own HWM observations. The entry does NOT change the
// master module.
//
// Database: the entry only ever touches an internally built in-memory
// synthetic fixture database (s2s-* tables, two synthetic credential
// rows, Agent authority seeded BWH_ACTIVE). There is no --db argument
// and no network, token, or remote call, so no invocation can point
// the entry at a production library. --target names the intended
// library and is recorded in the report; it does not select a file.
//
// Modes:
//   dry-run  Validate every fail-closed gate and build + verify the
//            readiness bundle in memory. No freeze receipt is emitted
//            in the report and no phase transition is performed.
//   execute  Validate the gates, build the entry's own freeze receipt,
//            and execute the C1 coordinator T1 freeze on the fixture
//            database, then verify the T1 receipt, the coordinator
//            receipt, and the coordinator log.
//
// Fail-closed gates (any failure stops before the freeze):
//   1. target — explicit --target required, must match
//      synthetic-* / isolated-*; production identifiers are rejected.
//   2. authority — the Agent authority record must exist and be
//      BWH_ACTIVE; the epoch is read live and never hard-coded.
//   3. credential manifest — credential version tracking must be
//      installed and the manifest must verify; its hash is the
//      baseline the coordinator re-checks at T1.
//   4. HWM stability — two observations of the C1 HWM must agree,
//      and both must agree with the bundle's write-lock receipt HWM.
//   5. readiness bundle — the four receipts verify and the bundle
//      digest matches.
//   6. writer coverage — the 28-item matrix must have zero open ids.
//   7. drain — the drain tracker must assert drained (no inflight
//      writes/callbacks, scheduler quiesced, HWM stable).
//
// Honesty note: the scheduler-quiescence and callback-drain evidence
// in this synthetic entry are fixture inputs (no live scheduler runs
// inside this CLI), exactly as in tools/d1-stage2/controlled-cli.mjs.
// They prove the bundle construction and the coordinator gates, not
// that a production scheduler is quiet. The gates that observe the
// database — authority phase, credential manifest, HWM stability —
// are real observations of the fixture database.

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

import {
  WRITER_AUTHORITY_TABLE,
  WRITER_PHASES,
  ensureWriterAuthority,
  readWriterAuthority,
} from "../../server/services/platform/c1-agent-writer-authority.mjs";
import {
  buildFreezeReceipt,
  readHighWaterMark,
  verifyFreezeReceipt,
} from "../../server/services/platform/c1/writer-freeze-receipt.mjs";
import {
  COORDINATOR_LOG_TABLE,
  buildWriterCoverageMatrix,
  createDrainTracker,
  createFreezeDrainCoordinator,
  verifyCoordinatorReceipt,
} from "../../server/services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";
import {
  SCHEDULER_JOBS,
  UNFENCED_WRITER_BASELINE,
  buildCallbackDrainReceipt,
  buildFreezeReadinessBundle,
  buildHwmCompletenessReceipt,
  buildSchedulerQuiescenceReceipt,
  verifyFreezeReadinessBundle,
} from "../../server/services/platform/d1-stage2-freeze-drain.mjs";
import {
  buildCredentialVersionManifest,
  ensureCredentialVersionTracking,
  verifyCredentialVersionManifest,
} from "../../server/services/platform/d1-stage2-credential-reconciliation.mjs";
import { SNAPSHOT_FIXTURE_DDL } from "../../server/services/platform/d1-stage2-source-manifest.mjs";

const DEFAULT_SNAPSHOT_ID = "s2s-c1-freeze-001";
const DEFAULT_CHECKPOINT_ID = "s2s-c1-freeze-checkpoint-001";
const TARGET_PATTERN = /^(synthetic|isolated)-[a-z0-9-]{3,80}$/;
const SNAPSHOT_ID_PATTERN = /^s2s-[a-z0-9-]{3,80}$/;
const OPERATOR_PATTERN = /^[A-Za-z0-9._-]{3,64}$/;
const CHECKPOINT_PATTERN = /^[A-Za-z0-9._-]{3,80}$/;
// R7-approved writer dispositions (same evidence ref the master
// coordinator test uses for its closed coverage matrix).
const FENCED_REF = "decisions/D3_28_ITEMS_DISPOSITION_R7_2026-11-24.md (R7-approved writer dispositions)";
const HWM_SEQ = 1;
const STOP_CONDITIONS = Object.freeze([
  "Reject every argument outside the explicit allowlist.",
  "Reject every mode except dry-run and execute.",
  "Reject a missing target and any production target identifier.",
  "Stop unless the Agent authority record is BWH_ACTIVE at its live epoch.",
  "Stop unless credential version tracking is installed and the manifest verifies.",
  "Stop unless two high-water-mark observations agree.",
  "Stop unless the readiness bundle, writer coverage, and drain tracker all verify.",
  "Stop on any module exception; never fall back to a real source, a remote target, or the admin route.",
  "Never transition writer authority except through the C1 coordinator T1 freeze.",
  "Never write to a production database.",
]);

export class C1FreezeEntryError extends Error {
  constructor(code, message, gate = null) {
    super(message);
    this.name = "C1FreezeEntryError";
    this.code = code;
    if (gate !== null) this.gate = gate;
  }
}

function fail(code, message, gate = null) {
  throw new C1FreezeEntryError(code, message, gate);
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function validateTarget(target) {
  if (typeof target !== "string" || target.length === 0) {
    fail("c1_freeze_target_rejected", "target is required: pass an explicit --target naming a synthetic-* or isolated-* library", "target");
  }
  if (!TARGET_PATTERN.test(target)) {
    fail("c1_freeze_target_rejected", "target must name a synthetic-* or isolated-* library; production targets are rejected", "target");
  }
  return { targetKind: target.startsWith("isolated-") ? "isolated" : "synthetic" };
}

function validateMode(mode) {
  if (mode !== "dry-run" && mode !== "execute") {
    fail("c1_freeze_mode_not_allowed", "only --mode dry-run and --mode execute are supported", "mode");
  }
  return mode;
}

function validateSnapshotId(snapshotId) {
  if (typeof snapshotId !== "string" || !SNAPSHOT_ID_PATTERN.test(snapshotId)) {
    fail("c1_freeze_snapshot_id_invalid", "--snapshot-id must match s2s-[a-z0-9-]{3,80}", "snapshot");
  }
  return snapshotId;
}

function validateCheckpointId(checkpointId) {
  if (typeof checkpointId !== "string" || !CHECKPOINT_PATTERN.test(checkpointId)) {
    fail("c1_freeze_checkpoint_id_invalid", "--checkpoint-id must be a 3-80 character audit id", "checkpoint");
  }
  return checkpointId;
}

function validateOperator(operator) {
  if (typeof operator !== "string" || !OPERATOR_PATTERN.test(operator)) {
    fail("c1_freeze_operator_invalid", "--operator is required and must be a 3-64 character audit alias", "operator");
  }
  return operator;
}

export function parseC1FreezeEntryArgs(argv = []) {
  if (!Array.isArray(argv) || !argv.every((value) => typeof value === "string")) {
    fail("c1_freeze_arguments_invalid", "arguments must be a string array");
  }
  const options = {
    mode: null,
    target: null,
    operator: null,
    snapshotId: DEFAULT_SNAPSHOT_ID,
    checkpointId: DEFAULT_CHECKPOINT_ID,
    json: false,
    help: false,
  };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help") {
      if (argv.length !== 1) fail("c1_freeze_argument_not_allowed", "--help must be used by itself");
      options.help = true;
      return options;
    }
    if (argument === "--json") {
      if (seen.has(argument)) fail("c1_freeze_argument_duplicate", "duplicate argument");
      seen.add(argument);
      options.json = true;
      continue;
    }
    if (argument !== "--mode" && argument !== "--target" && argument !== "--operator"
      && argument !== "--snapshot-id" && argument !== "--checkpoint-id") {
      fail("c1_freeze_argument_not_allowed", "argument is not allowlisted");
    }
    if (seen.has(argument)) fail("c1_freeze_argument_duplicate", "duplicate argument");
    seen.add(argument);
    const value = argv[index + 1];
    if (typeof value !== "string" || value.length === 0 || value.startsWith("--")) {
      fail("c1_freeze_argument_value_missing", "argument requires a value");
    }
    if (argument === "--mode") options.mode = value;
    if (argument === "--target") options.target = value;
    if (argument === "--operator") options.operator = value;
    if (argument === "--snapshot-id") options.snapshotId = value;
    if (argument === "--checkpoint-id") options.checkpointId = value;
    index += 1;
  }
  validateMode(options.mode);
  validateTarget(options.target);
  validateOperator(options.operator);
  validateSnapshotId(options.snapshotId);
  validateCheckpointId(options.checkpointId);
  return options;
}

// Synthetic fixture database: two small business tables, the credential
// table with version tracking and two synthetic credential rows, and the
// Agent authority record seeded BWH_ACTIVE by the real
// ensureWriterAuthority (epoch comes from the durable record, never
// from a constant in this module). In-memory only; the caller owns the
// handle and closes it. No credential values are ever read: rows are
// seeded with fixed synthetic refs and only counts/hashes leave the
// database.
export function createC1FreezeFixture({ now = () => new Date(), withCredentialTracking = true } = {}) {
  const db = new Database(":memory:");
  db.exec(`create table s2s_items (id integer primary key, value text not null, updated_at text not null);
    create table s2s_notes (id integer primary key, body text not null);`);
  db.prepare("insert into s2s_items (id, value, updated_at) values (1, 'a', '2026-11-21T00:00:00.000Z'), (2, 'b', '2026-11-21T00:01:00.000Z')").run();
  db.prepare("insert into s2s_notes (id, body) values (1, 'n')").run();
  db.exec(SNAPSHOT_FIXTURE_DDL.platform_portal_edge_credentials);
  if (withCredentialTracking) {
    ensureCredentialVersionTracking(db);
  }
  const seedCredentialRow = ({ requestId, channelRef, credentialRef }) => {
    db.prepare(`insert into platform_portal_edge_credentials (request_id, edge_channel_ref, edge_credential_ref, edge_material_digest, ordinal) values (?, ?, ?, ?, ?)`)
      .run(requestId, channelRef, credentialRef, "sha256:s2s-synthetic-material", 0);
  };
  seedCredentialRow({ requestId: "s2s-request-001", channelRef: "s2s-channel-a", credentialRef: "s2s-cred-001" });
  seedCredentialRow({ requestId: "s2s-request-002", channelRef: "s2s-channel-a", credentialRef: "s2s-cred-002" });
  ensureWriterAuthority(db, { now });
  return {
    db,
    close() {
      if (db.open) db.close();
    },
  };
}

// Write-lock receipt for the readiness bundle, built with the C1
// receipt module (see the HWM note at the top of this file). The
// shared buildWriteLockReceipt would use the master HWM definition
// and the C1 coordinator would refuse the freeze at T1.
function buildC1WriteLockReceipt(db, { snapshotId, checkpointId, now }) {
  const receipt = buildFreezeReceipt(db, { snapshotId, checkpointId, outstandingJobs: [], now });
  verifyFreezeReceipt(receipt);
  return {
    kind: "write-lock",
    snapshotId,
    receipt,
    doesNotProve: [
      "scheduler quiescence",
      "completed async callbacks",
      "durable high-water mark completeness",
      "safe cross-system freeze",
    ],
  };
}

function buildReadinessBundleFor(db, { snapshotId, checkpointId, credentialManifestHash, hwm, now }) {
  const writeLock = buildC1WriteLockReceipt(db, { snapshotId, checkpointId, now });
  // Fixture evidence, not a live-scheduler observation (see the
  // honesty note at the top of this file): every known scheduler job
  // is asserted quiesced and no callback is outstanding, because this
  // CLI runs against a synthetic fixture with no live scheduler.
  const schedulerQuiescence = buildSchedulerQuiescenceReceipt({
    snapshotId,
    evidence: Object.fromEntries(SCHEDULER_JOBS.map((job) => [job.id, true])),
    now,
  });
  const callbackDrain = buildCallbackDrainReceipt({ snapshotId, callbacks: [], now });
  const hwmCompleteness = buildHwmCompletenessReceipt({
    snapshotId,
    highWaterMark: { seq: HWM_SEQ, snapshotId },
    manifestSeq: HWM_SEQ,
    rowCounts: Object.fromEntries(hwm.tables.map((entry) => [entry.table, entry.rowCount])),
    now,
  });
  const bundle = buildFreezeReadinessBundle({
    snapshotId,
    writeLock,
    schedulerQuiescence,
    callbackDrain,
    hwmCompleteness,
    credentialManifestHash,
    now,
  });
  verifyFreezeReadinessBundle(bundle);
  return bundle;
}

function buildClosedCoverage() {
  const fenced = Object.fromEntries(
    UNFENCED_WRITER_BASELINE.map((entry) => entry.id)
      .filter((id) => id !== "U-F17")
      .map((id) => [id, FENCED_REF]),
  );
  return buildWriterCoverageMatrix({ fenced });
}

function buildDrainedTracker({ now, hwmObservations }) {
  const tracker = createDrainTracker({ timeoutMs: 60000, now });
  tracker.registerWrite("s2s-tx-1");
  tracker.registerCallback("s2s-cb-1");
  tracker.settleWrite("s2s-tx-1");
  tracker.settleCallback("s2s-cb-1");
  tracker.markSchedulerQuiesced();
  for (const observation of hwmObservations) {
    tracker.recordHwmObservation(observation);
  }
  return tracker;
}

export function runC1FreezeEntry({
  target,
  mode,
  operator,
  snapshotId = DEFAULT_SNAPSHOT_ID,
  checkpointId = DEFAULT_CHECKPOINT_ID,
  now = () => new Date(),
  db = null,
  onBeforeSecondObservation = null,
} = {}) {
  const { targetKind } = validateTarget(target);
  validateMode(mode);
  validateOperator(operator);
  validateSnapshotId(snapshotId);
  validateCheckpointId(checkpointId);
  if (onBeforeSecondObservation !== null && typeof onBeforeSecondObservation !== "function") {
    fail("c1_freeze_hook_invalid", "onBeforeSecondObservation must be a function");
  }

  const startedAt = now().toISOString();
  const fixture = db === null ? createC1FreezeFixture({ now }) : null;
  const handle = db ?? fixture.db;
  try {
    // Gate 2 — authority, read live. The epoch below is the durable
    // value just read; no epoch number is written anywhere in this
    // module.
    let authorityBefore;
    try {
      authorityBefore = readWriterAuthority(handle);
    } catch {
      fail("c1_freeze_authority_missing", "Agent writer authority record is missing or invalid; refusing the freeze", "authority");
    }
    if (!authorityBefore) {
      fail("c1_freeze_authority_missing", "Agent writer authority record is missing; refusing the freeze", "authority");
    }
    if (authorityBefore.phase !== WRITER_PHASES.BWH_ACTIVE) {
      fail("c1_freeze_authority_not_bwh", `Agent writer authority phase must be BWH_ACTIVE, current phase is ${authorityBefore.phase}`, "authority");
    }

    // Gate 3 — credential manifest in place and verifiable. Only the
    // manifest hash and row counts leave this step.
    let credentialManifestHash;
    let credentialLiveRowCount;
    try {
      const manifest = buildCredentialVersionManifest(handle, { snapshotId });
      if (verifyCredentialVersionManifest(manifest) !== true) {
        fail("c1_freeze_credential_manifest_missing", "credential version manifest did not verify; refusing the freeze", "credential-manifest");
      }
      credentialManifestHash = manifest.manifestHash;
      credentialLiveRowCount = manifest.liveRowCount;
    } catch (error) {
      if (error instanceof C1FreezeEntryError) throw error;
      fail("c1_freeze_credential_manifest_missing", "credential version tracking is not installed or not verifiable; refusing the freeze", "credential-manifest");
    }

    // The coordinator is created before the first HWM observation so
    // its Agent log tables exist (empty) for both observations and
    // for the bundle's write-lock receipt.
    const coordinator = createFreezeDrainCoordinator(handle, { snapshotId, now });

    // Gate 4 — HWM stability, first observation.
    const hwmFirst = readHighWaterMark(handle);

    // Gate 5 — readiness bundle (built and verified in memory).
    const bundle = buildReadinessBundleFor(handle, {
      snapshotId,
      checkpointId,
      credentialManifestHash,
      hwm: hwmFirst,
      now,
    });
    if (canonicalJson(bundle.receipts.writeLock.receipt.highWaterMark) !== canonicalJson(hwmFirst)) {
      fail("c1_freeze_hwm_unstable", "readiness bundle write-lock HWM does not match the first HWM observation; refusing the freeze", "hwm");
    }

    // Gate 4 (continued) — second observation, after the test hook.
    if (onBeforeSecondObservation !== null) onBeforeSecondObservation(handle);
    const hwmSecond = readHighWaterMark(handle);
    if (canonicalJson(hwmFirst) !== canonicalJson(hwmSecond)) {
      fail("c1_freeze_hwm_unstable", "high-water mark moved between the two observations; refusing the freeze", "hwm");
    }
    if (canonicalJson(bundle.receipts.writeLock.receipt.highWaterMark) !== canonicalJson(hwmSecond)) {
      fail("c1_freeze_hwm_unstable", "high-water mark moved away from the bundle write-lock HWM; refusing the freeze", "hwm");
    }

    // Gate 6 — writer coverage closed.
    const coverageMatrix = buildClosedCoverage();
    if (coverageMatrix.cutoverBlocked) {
      fail("c1_freeze_coverage_open", `cannot freeze: ${coverageMatrix.openIds.length} writer coverage items still open`, "coverage");
    }

    // Gate 7 — drain complete.
    const drainTracker = buildDrainedTracker({ now, hwmObservations: [hwmFirst, hwmSecond] });
    const drainStatus = drainTracker.assertDrained();

    const gates = {
      target: { passed: true, targetKind },
      authority: { passed: true, authorityTable: WRITER_AUTHORITY_TABLE, phase: authorityBefore.phase, epoch: authorityBefore.epoch },
      credentialManifest: { passed: true, manifestHash: credentialManifestHash, liveRowCount: credentialLiveRowCount },
      hwmStability: { passed: true, observations: 2, totalRows: hwmFirst.totalRows, tableCount: hwmFirst.tables.length },
      readinessBundle: { passed: true, bundleHash: bundle.bundleHash },
      coverage: { passed: true, openIds: [], cutoverBlocked: false, total: coverageMatrix.total },
      drain: { passed: true, inflightWrites: drainStatus.inflightWrites, inflightCallbacks: drainStatus.inflightCallbacks, hwmStable: drainStatus.hwmStable },
    };
    const safety = {
      syntheticOnly: true,
      notProductionEvidence: true,
      realBwhReads: 0,
      remoteNetworkCalls: 0,
      remoteD1Writes: 0,
      productionCredentialsRead: false,
      productionFreezeExecuted: false,
      scheduled: false,
      deployed: false,
      cutover: false,
    };

    if (mode === "dry-run") {
      return {
        schemaVersion: 1,
        event: "c1-freeze-entry",
        status: "DRY_RUN_PASS",
        mode: "dry-run",
        target,
        operator,
        snapshotId,
        checkpointId,
        startedAt,
        completedAt: now().toISOString(),
        authorityBefore: { authority: authorityBefore.authority, phase: authorityBefore.phase, epoch: authorityBefore.epoch },
        authorityAfter: null,
        phaseTransition: "none",
        freezeReceipt: null,
        coordinatorReceipt: null,
        dbProvenance: "synthetic-fixture (in-memory, removed after run)",
        gates,
        safety,
        stopConditions: [...STOP_CONDITIONS],
        stopReason: null,
        warning: "Dry run only: the readiness bundle was built in memory to validate the gates; no freeze receipt is emitted and no phase transition was performed. Scheduler and callback evidence are synthetic fixture inputs; they do not observe a live scheduler.",
      };
    }

    // Execute: the entry builds its own freeze receipt (pre-check),
    // then the C1 coordinator performs the T1 freeze — the only place
    // the phase moves. The coordinator re-reads the credential
    // manifest and rebuilds the T1 receipt under its own lock and
    // refuses on any movement; its receipt is authoritative.
    const entryReceipt = buildFreezeReceipt(handle, { snapshotId, checkpointId, outstandingJobs: [], now });
    verifyFreezeReceipt(entryReceipt);
    if (canonicalJson(entryReceipt.highWaterMark) !== canonicalJson(hwmSecond)) {
      fail("c1_freeze_hwm_unstable", "entry freeze receipt HWM moved away from the second HWM observation; refusing the freeze", "hwm");
    }
    const frozen = coordinator.freeze({
      readinessBundle: bundle,
      coverageMatrix,
      drainTracker,
      checkpointId,
      outstandingJobs: [],
    });
    const authorityAfter = readWriterAuthority(handle);
    if (!authorityAfter || authorityAfter.phase !== WRITER_PHASES.FROZEN
      || authorityAfter.epoch !== authorityBefore.epoch + 1) {
      fail("c1_freeze_post_freeze_mismatch", "post-freeze authority read does not show FROZEN at the live epoch + 1", "post-freeze");
    }
    verifyFreezeReceipt(frozen.freezeReceipt);
    const coordinatorReceiptCheck = verifyCoordinatorReceipt(handle, frozen.coordinatorReceipt);
    const logCheck = coordinator.verifyLog();

    return {
      schemaVersion: 1,
      event: "c1-freeze-entry",
      status: "FROZEN",
      mode: "execute",
      target,
      operator,
      snapshotId,
      checkpointId,
      startedAt,
      completedAt: now().toISOString(),
      authorityBefore: { authority: authorityBefore.authority, phase: authorityBefore.phase, epoch: authorityBefore.epoch },
      authorityAfter: { authority: authorityAfter.authority, phase: authorityAfter.phase, epoch: authorityAfter.epoch },
      phaseTransition: "T1 BWH_ACTIVE -> FROZEN",
      // The full T1 freeze receipt and coordinator receipt are the
      // structured output: anyone holding this report can re-verify
      // both digests without the in-memory objects. The entry's own
      // pre-check receipt is recorded by digest only (it differs from
      // the T1 receipt in timestamp alone).
      freezeReceipt: frozen.freezeReceipt,
      entryReceiptDigest: entryReceipt.receiptDigest,
      freezeReceiptVerified: true,
      coordinatorReceipt: frozen.coordinatorReceipt,
      coordinatorReceiptVerified: coordinatorReceiptCheck.valid === true,
      coordinatorLog: {
        table: COORDINATOR_LOG_TABLE,
        entries: logCheck.entries,
        verified: logCheck.valid === true,
      },
      dbProvenance: "synthetic-fixture (in-memory, removed after run)",
      gates,
      safety,
      stopConditions: [...STOP_CONDITIONS],
      stopReason: null,
      warning: "Synthetic-only evidence: the freeze ran on an internally built in-memory fixture database, not on a production or isolated library. Scheduler and callback evidence are synthetic fixture inputs; they do not observe a live scheduler.",
    };
  } finally {
    if (fixture !== null) fixture.close();
  }
}

function usage() {
  return [
    "C1 freeze entry (synthetic only) — T07",
    "",
    "node tools/d1-stage2/c1-freeze-entry.mjs --mode dry-run --target synthetic-<name> --operator <audit-alias> [--snapshot-id s2s-...] [--checkpoint-id ...] [--json]",
    "node tools/d1-stage2/c1-freeze-entry.mjs --mode execute --target synthetic-<name> --operator <audit-alias> [--snapshot-id s2s-...] [--checkpoint-id ...] [--json]",
    "",
    "Modes:",
    "  dry-run  Validate every fail-closed gate and build the readiness bundle in memory.",
    "           No freeze receipt is emitted and no phase transition is performed.",
    "  execute  Validate the gates, build the freeze receipt, and execute the C1 coordinator",
    "           T1 freeze (BWH_ACTIVE -> FROZEN) on the synthetic fixture database.",
    "",
    "Target:",
    "  --target is required and must name a synthetic or isolated library:",
    "  synthetic-<name> or isolated-<name> (lowercase letters, digits, hyphens).",
    "  Production identifiers (production, prod-*, live-*, ...) and a missing target",
    "  are rejected before any database work. The database is always an internally",
    "  built in-memory synthetic fixture; no --db argument exists, so no invocation",
    "  can point the entry at a production library.",
    "",
    "Fail-closed gates: target, Agent authority BWH_ACTIVE at its live epoch,",
    "credential manifest in place, HWM stable across two observations, readiness",
    "bundle verifies, writer coverage closed, drain complete.",
    "",
    "Path: Agent-only (platform_agent_writer_authority, C1 HWM, Agent coordinator",
    "log). The admin route and the shared executor are never used.",
    "",
  ].join("\n");
}

function stopRecord(error, operator = null) {
  // C1FreezeEntryError already carries a fixed code and a fixed
  // message, so it is kept as-is. Any other runtime exception is
  // mapped to a fixed generic code and message: the raw exception
  // text is never written to the report, because it may contain a
  // local path or an operator-supplied value. Only the inner error
  // code (never the message) is carried over when the error is one of
  // the known coded error classes.
  const isControlled = error instanceof C1FreezeEntryError;
  return {
    schemaVersion: 1,
    event: "c1-freeze-entry",
    status: "STOPPED",
    operator,
    gate: isControlled && typeof error.gate === "string" ? error.gate : null,
    stopCode: isControlled && typeof error.code === "string" ? error.code : "c1_freeze_execution_failed",
    stopReason: isControlled ? error.message : "C1 freeze entry failed",
    ...(typeof error?.code === "string" && !isControlled ? { innerCode: error.code } : {}),
    safety: {
      syntheticOnly: true,
      notProductionEvidence: true,
      realBwhReads: 0,
      remoteNetworkCalls: 0,
      remoteD1Writes: 0,
      productionCredentialsRead: false,
      productionFreezeExecuted: false,
      scheduled: false,
      deployed: false,
      cutover: false,
    },
    stopConditions: [...STOP_CONDITIONS],
  };
}

function writeHumanReport(report, stream) {
  stream.write("C1 freeze entry: " + report.status + "\n");
  stream.write("Mode: " + (report.mode ?? "unknown") + " (synthetic only)\n");
  if (report.target) stream.write("Target: " + report.target + "\n");
  if (report.operator) stream.write("Operator: " + report.operator + "\n");
  if (report.authorityBefore && report.authorityAfter) {
    stream.write(`Authority: ${report.authorityBefore.phase} epoch ${report.authorityBefore.epoch} -> ${report.authorityAfter.phase} epoch ${report.authorityAfter.epoch}\n`);
  } else if (report.authorityBefore) {
    stream.write(`Authority: ${report.authorityBefore.phase} epoch ${report.authorityBefore.epoch} (unchanged)\n`);
  }
  if (report.freezeReceipt) {
    stream.write("Freeze receipt: " + report.freezeReceipt.receiptDigest + "\n");
    stream.write("Coordinator receipt: " + report.coordinatorReceipt.transitionId + " seq " + report.coordinatorReceipt.seq + "\n");
  }
  if (report.stopCode) stream.write("Stop: " + report.stopCode + " — " + report.stopReason + "\n");
  stream.write("Not production evidence: true\n");
}

export function runC1FreezeEntryCli({
  argv = process.argv.slice(2),
  stdout = process.stdout,
  stderr = process.stderr,
  now = () => new Date(),
} = {}) {
  const jsonRequested = Array.isArray(argv) && argv.includes("--json");
  let options;
  try {
    options = parseC1FreezeEntryArgs(argv);
  } catch (error) {
    const report = stopRecord(error);
    if (jsonRequested) stdout.write(JSON.stringify(report, null, 2) + "\n");
    else writeHumanReport(report, stderr);
    return 2;
  }
  if (options.help) {
    stdout.write(usage());
    return 0;
  }
  try {
    const report = runC1FreezeEntry({
      target: options.target,
      mode: options.mode,
      operator: options.operator,
      snapshotId: options.snapshotId,
      checkpointId: options.checkpointId,
      now,
    });
    if (options.json) stdout.write(JSON.stringify(report, null, 2) + "\n");
    else writeHumanReport(report, stdout);
    return 0;
  } catch (error) {
    const report = stopRecord(error, options.operator);
    if (options.json) stdout.write(JSON.stringify(report, null, 2) + "\n");
    else writeHumanReport(report, stderr);
    return 1;
  }
}

function isDirectExecution() {
  return typeof process.argv[1] === "string"
    && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
}

if (isDirectExecution()) {
  process.exitCode = runC1FreezeEntryCli();
}
