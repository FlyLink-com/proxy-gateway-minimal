// C1 Stage 2 — loopback-only C1 freeze procedure (C1 cutover supplement).
//
// This is the C1 counterpart of createD1FreezeExecutor: the same
// A0 → A3 → B shape, but driving the C1 coordinator (Agent writer
// authority) instead of the PLATFORM coordinator (global writer
// authority). It exists because the PLATFORM executor cannot run the
// supplement:
//
// - The executor refuses a reused snapshotId at A0
//   (freeze_snapshot_id_conflict, d1-freeze-executor.mjs): the
//   supplement reuses the production snapshot id
//   (s2s-d1-freeze-20261206-c1cutover) so the C1 T1 receipt, the
//   rebuilt manifest and the later binding all carry the id of the
//   snapshot file that already exists. The C1 coordinator itself
//   does not refuse reuse; only the PLATFORM executor's A0 does.
// - The executor's A0/A1/B are PLATFORM-specific (PLATFORM
//   coordinator-log and snapshot-gate-log checks, lead-purge apply
//   steps tied to the global freeze). The C1 procedure checks the
//   C1 logs instead and never touches the global authority row.
//
// What is reused from the executor (same live wiring, same
// constants): the coverage inputs (FENCED_REFS / WAIVERS /
// OUT_OF_SCOPE + expected counts + waiver-authorization allowlist),
// deriveFreezeCheckpointId, defaultRunPurgeCli,
// defaultCheckReferralCliProcess, MIN_OBSERVATION_INTERVAL_MS, and
// the shared receipt builders in d1-stage2-freeze-drain.mjs. The
// write-lock receipts are built with the C1 receipt module (the
// drill tool's buildC1WriteLockReceipt shape), because the C1
// coordinator's T1 receipt — built by the same module — must match
// the bundle's write-lock HWM field for field.
//
// Scheduler stops are stop-first-then-verify for W-111/W-112/
// W-114/W-115 (mirroring executor A1): each scheduler's stop()
// is called here and the post-stop state is checked live against
// the executor's post-stop criteria. The earlier verify-only
// design assumed the PLATFORM freeze had already stopped these
// schedulers in this process, but the process has restarted since
// the PLATFORM freeze (deployment restarts), so a fresh process
// starts with live schedulers and verify-only refuses every C1
// freeze with freeze_scheduler_not_quiesced. W-113 has no status
// API, so its stop() is called again (mirroring executor A1) and
// the call timestamps are the evidence. W-116/W-117/W-118/METERING
// are proven by the live traffic-accounting reads. W-119 is proven
// by a purge-CLI dry-run plus a live platform_leads count (the
// leads were already purged by the PLATFORM freeze; no apply runs
// before the freeze). W-120 is proven by a live ps check.
//
// The procedure never accepts a caller-fabricated bundle, matrix
// or receipt: everything is built live from the held wiring. The
// request body may only carry snapshotId, checkpointId,
// outstandingJobs and the optional T-0 checklist line (enforced by
// the route's shared validateD1FreezeBody plus the snapshotId
// requirement: there is no held C1 coordinator to default from).

import {
  defaultCheckReferralCliProcess,
  defaultRunPurgeCli,
  deriveFreezeCheckpointId,
  D1_FREEZE_COVERAGE_EXPECTED_COUNTS,
  D1_FREEZE_COVERAGE_FENCED_REFS,
  D1_FREEZE_COVERAGE_OUT_OF_SCOPE,
  D1_FREEZE_COVERAGE_WAIVER_AUTHORIZATION_IDS,
  D1_FREEZE_COVERAGE_WAIVERS,
  D1_FREEZE_EXECUTION_SCHEMA_VERSION,
  MIN_OBSERVATION_INTERVAL_MS,
} from "../d1-freeze-executor.mjs";
import {
  buildCallbackDrainReceipt,
  buildFreezeReadinessBundle,
  buildHwmCompletenessReceipt,
  buildSchedulerQuiescenceReceipt,
} from "../d1-stage2-freeze-drain.mjs";
import {
  assertCredentialVersionTrackingInstalled,
  buildCredentialVersionManifest,
  detectCredentialRotations,
  isCredentialReconciliationError,
  verifyCredentialVersionManifest,
} from "../d1-stage2-credential-reconciliation.mjs";
import { ensureDeltaJournal, readJournalEntries } from "../d1-card8-delta-journal.mjs";
import {
  buildFreezeReceipt,
  readHighWaterMark,
  sameHighWaterMark,
  verifyFreezeReceipt,
} from "./writer-freeze-receipt.mjs";
import {
  buildWriterCoverageMatrix,
  createDrainTracker,
  readSnapshotGateLog,
  verifyCoordinatorReceipt,
} from "./d1-card9-freeze-drain-coordinator.mjs";
import { readWriterAuthority } from "../c1-agent-writer-authority.mjs";

const SNAPSHOT_ID_PATTERN = /^s2s-[a-z0-9-]{3,80}$/;
// Mirrors d1-freeze-executor.mjs defaults; keep in sync.
const DRAIN_TIMEOUT_MS = 600000;
const INFLIGHT_POLL_INTERVAL_MS = 2000;
const INFLIGHT_POLL_TIMEOUT_MS = 60000;
const WELCOME_SETTLE_POLL_INTERVAL_MS = 1000;
const OBSERVATION_INTERVAL_MS = MIN_OBSERVATION_INTERVAL_MS;

class C1FreezeLocalError extends Error {
  constructor(code, message, executionEvidence) {
    super(message);
    this.name = "C1FreezeLocalError";
    this.code = code;
    if (executionEvidence !== undefined) this.executionEvidence = executionEvidence;
  }
}

function c1FreezeError(code, message, evidence) {
  return new C1FreezeLocalError(code, message, evidence);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// T07 B-line (mirrors the executor): !(observedMs >= MIN) also
// refuses a NaN elapsed value, where a plain `< MIN` would let NaN
// through.
function assertObservationWindowElapsed(window, observedMs, evidence) {
  if (!(observedMs >= MIN_OBSERVATION_INTERVAL_MS)) {
    throw c1FreezeError(
      "freeze_observation_window_too_short",
      `${window} observation lasted ${observedMs} ms, below the ${MIN_OBSERVATION_INTERVAL_MS} ms formal observation-interval floor — the observation window is too short to prove quiescence; stop and report, do not freeze on an unobserved drain`,
      evidence,
    );
  }
  return observedMs;
}

function assertNonEmptyString(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw c1FreezeError("freeze_validation_error", `${field} must be a non-empty string`);
  }
  return value;
}

function assertOutstandingJobs(jobs) {
  if (!Array.isArray(jobs)) {
    throw c1FreezeError("freeze_validation_error", "outstandingJobs must be an array of { ref, kind }");
  }
  for (const [index, job] of jobs.entries()) {
    if (!job || typeof job !== "object" || Array.isArray(job)
      || typeof job.ref !== "string" || job.ref.length === 0
      || typeof job.kind !== "string" || job.kind.length === 0) {
      throw c1FreezeError("freeze_validation_error", `outstandingJobs[${index}] requires a non-empty ref and kind`);
    }
  }
  return jobs;
}

// N1 (mirrors the executor's readCredentialManifest): verify-only,
// never installs tracking. Any failure refuses the freeze with
// freeze_credential_tracking_missing instead of freezing on a blind
// HWM. The drill tool additionally verifies the manifest; do the
// same here.
function readCredentialManifest(db, snapshotId, evidence) {
  let manifest;
  try {
    assertCredentialVersionTrackingInstalled(db);
    manifest = buildCredentialVersionManifest(db, { snapshotId });
  } catch (error) {
    if (isCredentialReconciliationError(error)) {
      throw c1FreezeError(
        "freeze_credential_tracking_missing",
        `credential version tracking is not installed or not verifiable (${error.code}) — install credential version tracking and backfill pre-existing credential rows before freezing; do not freeze on a high-water mark that cannot see in-place credential rotations`,
        evidence,
      );
    }
    throw error;
  }
  if (verifyCredentialVersionManifest(manifest) !== true) {
    throw c1FreezeError(
      "freeze_credential_manifest_missing",
      "credential version manifest did not verify; refusing the freeze",
      evidence,
    );
  }
  return manifest;
}

// The manifest comparison for one drain observation (mirrors the
// executor). Only counts are reported; no credential PK or value
// ever enters the message.
function assertSameCredentialManifest(lockManifest, observedManifest, evidence) {
  if (observedManifest.manifestHash === lockManifest.manifestHash) return;
  let diffSummary = "";
  try {
    const diff = detectCredentialRotations(lockManifest, observedManifest);
    diffSummary = `, rotated ${diff.rotated.length}, added ${diff.added.length}, deleted ${diff.deleted.length}`;
  } catch {
    diffSummary = "";
  }
  throw c1FreezeError(
    "freeze_credential_version_moved",
    `credential versions moved during the C1 drain (manifest hash ${lockManifest.manifestHash.slice(0, 12)}… -> ${observedManifest.manifestHash.slice(0, 12)}…${diffSummary}) — an in-place credential rotation is invisible to the row-count/updated_at high-water mark, so the freeze is refused; stop and report, do not freeze on a moved credential manifest`,
    evidence,
  );
}

// Drill-tool shape (tools/d1-stage2/c1-freeze-entry.mjs): the C1
// write-lock receipt, built with the C1 receipt module and verified
// with it. The shared bundle builder verifies it again with the
// master verifier (the drill proves the two verifiers agree on this
// receipt shape).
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

// Minimal purge-receipt parsing (mirrors the executor's
// parsePurgeReceipt; that helper is not exported). Only the parsed
// JSON and the process outcome are used; the raw stdout is kept in
// the evidence for the operator.
function parsePurgeReceipt(run, step) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(run.stdout || "").trim());
  } catch {
    parsed = null;
  }
  return { step, command: run.command, exitCode: run.exitCode, timedOut: run.timedOut, stdout: run.stdout, stderr: run.stderr, parsed };
}

function assertPurgeReceipt(receipt, { mode, status, exitCode }) {
  const parsed = receipt.parsed;
  if (receipt.timedOut || receipt.exitCode !== exitCode || !parsed
    || parsed.command !== "purge" || parsed.mode !== mode || parsed.status !== status) {
    throw c1FreezeError(
      "freeze_purge_cli_mismatch",
      `lead-purge CLI step ${receipt.step} did not match its expected receipt (mode ${mode}, status ${status}, exit ${exitCode}); got exit ${receipt.exitCode} and stdout ${JSON.stringify(receipt.stdout)}`,
    );
  }
  return parsed;
}

export function createC1FreezeLocalProcedure({
  db,
  coordinator,
  deferredSnapshot = null,
  trafficAccounting = null,
  coinCommerceStore = null,
  dbPath = null,
  schedulerEnabled = {},
  rotationCreation = null,
  now = () => new Date(),
  sleep = defaultSleep,
  runPurgeCli = defaultRunPurgeCli,
  checkReferralCliProcess = defaultCheckReferralCliProcess,
  // Latest incremental manifest seq for this snapshot. The default
  // (no manifest source wired) is 0: the A3 gate then requires an
  // empty journal for this snapshot — the fresh-snapshot shape — and
  // fails closed on any journal entry. Mirrors the executor.
  manifestSeqProvider = () => 0,
  drainTimeoutMs = DRAIN_TIMEOUT_MS,
  observationIntervalMs = OBSERVATION_INTERVAL_MS,
  inflightPollIntervalMs = INFLIGHT_POLL_INTERVAL_MS,
  inflightPollTimeoutMs = INFLIGHT_POLL_TIMEOUT_MS,
  welcomeSettlePollIntervalMs = WELCOME_SETTLE_POLL_INTERVAL_MS,
} = {}) {
  if (!db || typeof db.prepare !== "function" || typeof db.transaction !== "function") {
    throw c1FreezeError("freeze_validation_error", "C1 freeze procedure requires the control-database handle (db.prepare / db.transaction)");
  }
  if (!coordinator || typeof coordinator.freeze !== "function" || typeof coordinator.snapshotId !== "string") {
    throw c1FreezeError("freeze_validation_error", "C1 freeze procedure requires the C1 freeze coordinator");
  }
  // T07 B-line: refuse a sub-floor observation interval at
  // construction, before any scheduler is observed (mirrors the
  // executor; the windows themselves are additionally verified
  // against the elapsed clock below).
  if (typeof observationIntervalMs !== "number" || !Number.isFinite(observationIntervalMs) || observationIntervalMs < MIN_OBSERVATION_INTERVAL_MS) {
    throw c1FreezeError("freeze_validation_error", `observationIntervalMs must be a finite number >= ${MIN_OBSERVATION_INTERVAL_MS} ms (formal observation-interval floor); got ${JSON.stringify(observationIntervalMs)}`);
  }

  const timestamp = () => now().toISOString();
  const wiring = coordinator.scheduler || {};
  const enabled = {
    coinCommerce: schedulerEnabled.coinCommerce === true,
    welcomeBonus: schedulerEnabled.welcomeBonus === true,
    rotation: schedulerEnabled.rotation === true,
    deferred: schedulerEnabled.deferred === true,
    portalReferrals: schedulerEnabled.portalReferrals === true,
  };

  async function executeFreeze(input = {}) {
    const evidence = { steps: {} };
    try {
      return await runFreeze(input, evidence);
    } catch (error) {
      if (error && typeof error === "object" && error.executionEvidence === undefined) {
        error.executionEvidence = evidence;
      }
      throw error;
    }
  }

  async function runFreeze(input, evidence) {
    const snapshotId = input.snapshotId;
    if (typeof snapshotId !== "string" || !SNAPSHOT_ID_PATTERN.test(snapshotId)) {
      throw c1FreezeError("freeze_validation_error", `snapshotId must match s2s-[a-z0-9-]{3,80}, got ${JSON.stringify(snapshotId)}`, evidence);
    }
    const checkpointId = input.checkpointId ?? deriveFreezeCheckpointId(snapshotId, now());
    const outstandingJobs = assertOutstandingJobs(input.outstandingJobs ?? []);
    const t0ChecklistLine = typeof input.t0ChecklistLine === "string" && input.t0ChecklistLine.length > 0
      ? input.t0ChecklistLine
      : null;
    assertNonEmptyString(checkpointId, "checkpoint id");
    evidence.snapshotId = snapshotId;
    evidence.checkpointId = checkpointId;
    evidence.outstandingJobs = outstandingJobs;

    // ---- A0: confirm authority, verify log, gate idle, coverage ----
    // Confirm-then-write: confirm the live Agent authority state
    // (BWH / BWH_ACTIVE) and record the confirmed epoch value; the
    // freeze itself writes confirmed epoch + 1 via the coordinator,
    // whose durable guard enforces +1. No epoch value is ever
    // assumed here. The global authority row is never read or
    // written by this procedure.
    const authorityBefore = coordinator.currentAuthority();
    if (authorityBefore.authority !== "BWH" || authorityBefore.phase !== "BWH_ACTIVE") {
      throw c1FreezeError(
        "freeze_authority_mismatch",
        `C1 freeze requires Agent authority BWH / phase BWH_ACTIVE (verify only, never install); got ${JSON.stringify({ authority: authorityBefore.authority, phase: authorityBefore.phase, epoch: authorityBefore.epoch })}`,
        evidence,
      );
    }
    evidence.steps.a0Authority = { authority: authorityBefore.authority, phase: authorityBefore.phase, epoch: authorityBefore.epoch, at: timestamp() };

    // Refuse a missing/corrupt history before any scheduler is
    // observed. T1 checks it again in the same transaction as the
    // state change.
    coordinator.verifyLog();

    // The C1 snapshot gate must hold no instruction for this
    // snapshot: issuing a second freeze under an id that already
    // has an instruction would break the journal / snapshot-gate
    // binding for the earlier round. (The C1 gate log is empty
    // before the first C1 instruction; this check is the C1
    // counterpart of the executor's A0 gate-idle check, which reads
    // the PLATFORM log.)
    const gateEntries = readSnapshotGateLog(db)
      .filter((entry) => entry.kind === "instruction" && entry.snapshotId === snapshotId);
    const snapshotGateIdle = gateEntries.length === 0;
    evidence.steps.a0SnapshotGate = { idle: snapshotGateIdle, instructionsForSnapshot: gateEntries.length, at: timestamp() };
    if (!snapshotGateIdle) {
      throw c1FreezeError("freeze_snapshot_gate_busy", `C1 snapshot gate already holds an instruction for ${snapshotId}`, evidence);
    }

    const coverageMatrix = buildWriterCoverageMatrix({
      fenced: { ...D1_FREEZE_COVERAGE_FENCED_REFS },
      waivers: { ...D1_FREEZE_COVERAGE_WAIVERS },
      outOfScope: { ...D1_FREEZE_COVERAGE_OUT_OF_SCOPE },
    });
    const counts = {
      open: coverageMatrix.counts?.open ?? -1,
      fenced: coverageMatrix.counts?.fenced ?? -1,
      waived: coverageMatrix.counts?.waived ?? -1,
      outOfScope: coverageMatrix.counts?.outOfScope ?? -1,
    };
    // Expected counts derived from the same approved inputs (F20):
    // never literals, so a disposition change moves the expectation
    // with it.
    const expectedCounts = D1_FREEZE_COVERAGE_EXPECTED_COUNTS;
    evidence.steps.a0Coverage = {
      counts,
      expectedCounts,
      cutoverBlocked: coverageMatrix.cutoverBlocked,
      openIds: coverageMatrix.openIds,
      matrixDigest: coverageMatrix.matrixDigest,
      at: timestamp(),
    };
    const unknownWaiver = (coverageMatrix.entries ?? []).find(
      (entry) => entry.status === "waived" && !D1_FREEZE_COVERAGE_WAIVER_AUTHORIZATION_IDS.includes(entry.evidence?.ref),
    );
    if (unknownWaiver) {
      throw c1FreezeError(
        "freeze_coverage_waiver_unknown",
        `writer coverage waiver for ${unknownWaiver.id} cites authorization ${JSON.stringify(unknownWaiver.evidence?.ref)} which is not on the approved waiver-authorization allowlist`,
        evidence,
      );
    }
    // Checked BEFORE any scheduler is observed: the coverage
    // refusal must happen while everything is still running.
    if (coverageMatrix.cutoverBlocked
      || counts.open !== expectedCounts.open
      || counts.fenced !== expectedCounts.fenced
      || counts.waived !== expectedCounts.waived
      || counts.outOfScope !== expectedCounts.outOfScope) {
      throw c1FreezeError(
        "freeze_coverage_open",
        `cannot freeze: writer coverage is not fully fenced (counts ${JSON.stringify(counts)}, expected ${JSON.stringify(expectedCounts)}, cutoverBlocked ${coverageMatrix.cutoverBlocked}, open ${JSON.stringify(coverageMatrix.openIds)})`,
        evidence,
      );
    }

    const tracker = createDrainTracker({ timeoutMs: drainTimeoutMs, now });
    const schedulerJobs = {};
    const schedulerEvidence = {};

    function absentJob(jobId, reason) {
      schedulerJobs[jobId] = { created: false, reason, at: timestamp() };
      schedulerEvidence[jobId] = true;
    }
    function requireRef(jobId, ref, flagName) {
      if (ref) return ref;
      if (enabled[flagName]) {
        throw c1FreezeError(
          "freeze_scheduler_wiring_missing",
          `scheduler job ${jobId} is enabled but its live reference is missing from the freeze wiring`,
          evidence,
        );
      }
      return null;
    }

    // ---- A1 (T-2): stop the schedulers, then verify stopped ----
    // Mirrors executor A1: each scheduler is stopped here (its own
    // stop() / stopTick()) and the post-stop state is checked live
    // against the executor's post-stop criteria. A scheduler that
    // stays armed after stop() — or whose stop() throws — is a
    // refusal (freeze_scheduler_not_quiesced / the thrown error);
    // nothing proceeds past A1. The post-HWM re-reads below are
    // the 60 s observation window for these ticks, reusing the HWM
    // sleep instead of a second 60 s sleep (W-115 included).
    // W-113 has no status API; its stop() is called again
    // (mirroring executor A1) and the call timestamps are the
    // evidence.
    // W-111 coin-commerce coordinator. stop() first (mirroring
    // executor A1), then verify the post-stop state.
    const commerceRef = requireRef("W-111", wiring.coinCommerceCoordinator ?? null, "coinCommerce");
    if (commerceRef) {
      const pre = commerceRef.getStatus();
      const stopCalledAt = timestamp();
      await commerceRef.stop();
      const stopResolvedAt = timestamp();
      const post = commerceRef.getStatus();
      schedulerJobs["W-111"] = { created: true, pre, stopCalledAt, stopResolvedAt, post };
      if (post.timerArmed !== false || post.inFlightSettled !== true) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-111 coin-commerce coordinator did not settle after stop(): ${JSON.stringify(post)}`, evidence);
      }
      schedulerEvidence["W-111"] = true;
    } else {
      absentJob("W-111", "coin-commerce coordinator was not created in this process (coinsCommerceEnabled is false)");
    }

    // W-112 welcome-bonus coordinator. stop() first (mirroring
    // executor A1); stop() alone does not wait for the pass in
    // flight, so poll getStatus() until activePassSettled,
    // bounded by the drain timeout.
    const welcomeRef = requireRef("W-112", wiring.welcomeBonusCoordinator ?? null, "welcomeBonus");
    if (welcomeRef) {
      const pre = welcomeRef.getStatus();
      const stopCalledAt = timestamp();
      await welcomeRef.stop();
      const stopResolvedAt = timestamp();
      let post = welcomeRef.getStatus();
      let polls = 0;
      while (post.activePassSettled !== true) {
        if (tracker.status().elapsedMs >= drainTimeoutMs) {
          throw c1FreezeError("freeze_drain_timeout", `W-112 welcome-bonus pass did not settle within the drain timeout (${drainTimeoutMs} ms)`, evidence);
        }
        await sleep(welcomeSettlePollIntervalMs);
        polls += 1;
        post = welcomeRef.getStatus();
      }
      schedulerJobs["W-112"] = { created: true, pre, stopCalledAt, stopResolvedAt, post, settlePolls: polls };
      if (post.timerArmed !== false) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-112 welcome-bonus timer still armed after stop(): ${JSON.stringify(post)}`, evidence);
      }
      schedulerEvidence["W-112"] = true;
    } else {
      absentJob("W-112", "welcome-bonus coordinator was not created in this process (registrationWelcomeCoinsWorkerEnabled is false)");
    }

    // W-113 deferred-transition coordinator. It has no getStatus;
    // the positive evidence is the stop() call timestamp and the
    // awaited resolve timestamp (mirrors executor A1).
    const deferredRef = deferredSnapshot ?? null;
    if (deferredRef) {
      if (typeof deferredRef.stop !== "function") {
        throw c1FreezeError("freeze_scheduler_wiring_missing", "W-113 deferred-transition snapshot does not expose stop()", evidence);
      }
      const stopCalledAt = timestamp();
      await deferredRef.stop();
      const stopResolvedAt = timestamp();
      schedulerJobs["W-113"] = { created: true, stopCalledAt, stopResolvedAt, t0ChecklistLine };
      schedulerEvidence["W-113"] = true;
    } else if (enabled.deferred) {
      throw c1FreezeError("freeze_scheduler_wiring_missing", "scheduler job W-113 is enabled but its live reference is missing from the freeze wiring", evidence);
    } else {
      absentJob("W-113", "deferred-transition coordinator was not created in this process (walletFirstDeferredRuntimeEnabled is false)");
    }

    // W-114 data-pack rotation coordinator. stop() first
    // (mirroring executor A1); stop() is synchronous. The
    // quiescence conclusion is an inference (post-stop getStatus()
    // + completedBatches unchanged over the observation window,
    // checked after the HWM sleep below).
    const rotationRef = requireRef("W-114", wiring.rotationCoordinator ?? null, "rotation");
    let rotationPreBatches = null;
    if (rotationRef) {
      const pre = rotationRef.getStatus();
      rotationPreBatches = pre.completedBatches;
      const stopCalledAt = timestamp();
      await rotationRef.stop();
      const stopResolvedAt = timestamp();
      const post = rotationRef.getStatus();
      schedulerJobs["W-114"] = { created: true, pre, stopCalledAt, stopResolvedAt, post, inference: "stop() clears the timer and sets running=false; no wake can fire afterwards (schedule() is only re-armed from start() or the recover completion callback, guarded by running)" };
      if (post.running !== false || post.timerArmed !== false) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-114 rotation coordinator did not stop: ${JSON.stringify(post)}`, evidence);
      }
      schedulerEvidence["W-114"] = true;
    } else {
      schedulerJobs["W-114"] = {
        created: false,
        reason: "rotation coordinator was not created in this process",
        rotationCreation: rotationCreation ?? null,
        wiringReport: coordinator.schedulerWiring().rotationCoordinator,
        at: timestamp(),
      };
      schedulerEvidence["W-114"] = true;
    }

    // W-115 portal referrals 30 s tick. stopTick() first
    // (mirroring executor A1); it awaits the tick in flight, so
    // the post-stop read is the stopped state. The tick is re-read
    // after the HWM observation window below (the two reads 60 s
    // apart are the observation window for this tick, reusing the
    // HWM sleep instead of a second 60 s sleep).
    const portalRef = requireRef("W-115", wiring.portalReferrals ?? null, "portalReferrals");
    if (portalRef) {
      const pre = portalRef.getTickStatus();
      const stopTickCalledAt = timestamp();
      const stopTickResult = await portalRef.stopTick();
      const post = portalRef.getTickStatus();
      schedulerJobs["W-115"] = { created: true, pre, stopTickCalledAt, stopTickResult, post };
      if (post.timerArmed !== false || post.tickInFlight !== false) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-115 referral tick did not stop: ${JSON.stringify(post)}`, evidence);
      }
      schedulerEvidence["W-115"] = true;
    } else {
      absentJob("W-115", "portal referrals were not created in this process (portalReferralsEnabled is false)");
    }

    // W-119 lead purge CLI. The leads were already purged by the
    // PLATFORM freeze, so no apply runs before this freeze: a
    // dry-run (read-only) proves the CLI exits cleanly with nothing
    // eligible, and the live table read proves no lead rows remain.
    if (typeof dbPath !== "string" || dbPath.length === 0) {
      throw c1FreezeError("freeze_purge_cli_dbpath_missing", "W-119 lead-purge CLI steps need the control-database path (SUBSCRIPTION_CONTROL_DB_PATH / CONTROL_DB_PATH)", evidence);
    }
    const purgeA = parsePurgeReceipt(await runPurgeCli({ dbPath, apply: false }), "A");
    const purgeAParsed = assertPurgeReceipt(purgeA, { mode: "dry-run", status: "planned", exitCode: 0 });
    if (purgeAParsed.counts?.eligibleLeadCount !== 0) {
      throw c1FreezeError(
        "freeze_purge_cli_mismatch",
        `lead-purge CLI dry-run reports ${purgeAParsed.counts?.eligibleLeadCount} eligible leads after the PLATFORM freeze — stop and report, do not freeze with leads to purge`,
        evidence,
      );
    }
    const leadRows = db.prepare("select count(*) as n from platform_leads").get().n;
    const expiredLeadRows = db.prepare("select count(*) as n from platform_leads where expires_at <= datetime('now')").get().n;
    if (leadRows !== 0 || expiredLeadRows !== 0) {
      throw c1FreezeError(
        "freeze_purge_cli_mismatch",
        `lead rows remain after the PLATFORM freeze (platform_leads ${leadRows}, expired ${expiredLeadRows})`,
        evidence,
      );
    }
    schedulerJobs["W-119"] = { created: true, stepA: purgeA, stepC: { leadRows, expiredLeadRows }, at: timestamp() };
    schedulerEvidence["W-119"] = true;

    // W-120 referral-policy CLI: no related process may be running.
    const referralCli = await checkReferralCliProcess();
    schedulerJobs["W-120"] = { ...referralCli, at: timestamp() };
    if (referralCli.found) {
      throw c1FreezeError("freeze_scheduler_not_quiesced", `W-120 referral-policy CLI process is still running: ${JSON.stringify(referralCli.matches)}`, evidence);
    }
    schedulerEvidence["W-120"] = true;
    evidence.steps.a1SchedulerJobs = schedulerJobs;

    // ---- A2 (T-3): write lock first, then drain proof ----
    // Mirrors the executor: the credential lock manifest is built
    // just before the write-lock receipt and re-checked at each
    // drain observation — HWM stability alone cannot see an
    // in-place credential rotation. ensureDeltaJournal first, so
    // the table set the receipt scans is stable before the lock is
    // taken.
    ensureDeltaJournal(db);
    const credentialLockManifest = readCredentialManifest(db, snapshotId, evidence);
    evidence.steps.a2CredentialLock = {
      manifestHash: credentialLockManifest.manifestHash,
      liveRowCount: credentialLockManifest.liveRowCount,
      tombstoneCount: credentialLockManifest.tombstoneCount,
      backfilledCount: credentialLockManifest.backfilledCount,
      at: timestamp(),
    };
    const a2WriteLock = buildC1WriteLockReceipt(db, { snapshotId, checkpointId, now });
    const a2LockHighWaterMark = a2WriteLock.receipt.highWaterMark;
    evidence.steps.a2WriteLock = {
      receiptDigest: a2WriteLock.receipt.receiptDigest,
      highWaterMark: a2LockHighWaterMark,
      at: timestamp(),
    };
    if (!trafficAccounting || typeof trafficAccounting.getInFlightStatus !== "function") {
      throw c1FreezeError("freeze_traffic_accounting_missing", "drain proof needs the live traffic-accounting service (getInFlightStatus)", evidence);
    }
    const inflightReads = [];
    let inflight = trafficAccounting.getInFlightStatus();
    inflightReads.push({ at: timestamp(), ...inflight });
    // The deadline uses the injected clock (now), not the wall
    // clock, so tests with a fake clock fast-forward instead of
    // waiting out the real 60 s.
    const inflightDeadlineMs = now().getTime() + inflightPollTimeoutMs;
    while ((inflight.inFlightObservations !== 0 || inflight.inFlightDeltaSampleWrites !== 0 || inflight.inFlightCumulativeSampleWrites !== 0 || inflight.quiesced !== true)
      && now().getTime() < inflightDeadlineMs) {
      await sleep(inflightPollIntervalMs);
      inflight = trafficAccounting.getInFlightStatus();
      inflightReads.push({ at: timestamp(), ...inflight });
    }
    evidence.steps.a2Inflight = { reads: inflightReads };
    if (inflight.inFlightObservations !== 0 || inflight.inFlightDeltaSampleWrites !== 0 || inflight.inFlightCumulativeSampleWrites !== 0 || inflight.quiesced !== true) {
      throw c1FreezeError("freeze_drain_pending", `traffic-accounting still has work in flight after ${inflightPollTimeoutMs} ms: ${JSON.stringify(inflight)}`, evidence);
    }
    schedulerEvidence["W-116"] = true;
    schedulerEvidence["W-117"] = true;
    schedulerEvidence["W-118"] = true;
    schedulerEvidence["METERING"] = true;
    schedulerJobs["W-116"] = { created: true, evidence: "no collection in flight (getInFlightStatus() reads 0); snapshot gate reports idle (A0, no instruction for this snapshot)", at: timestamp() };
    schedulerJobs["W-117"] = { created: true, evidence: "no sample write in flight (inFlightDeltaSampleWrites 0)", at: timestamp() };
    schedulerJobs["W-118"] = { created: true, evidence: "no sample write in flight (inFlightCumulativeSampleWrites 0)", at: timestamp() };
    schedulerJobs["METERING"] = { created: true, evidence: "no business call in flight (inFlightObservations 0)", at: timestamp() };

    const hwmFirstAtMs = now().getTime();
    const hwmFirst = readHighWaterMark(db);
    tracker.recordHwmObservation(hwmFirst);
    // N1: the credential manifest is re-read at each HWM
    // observation and must still equal the lock manifest.
    const credentialFirst = readCredentialManifest(db, snapshotId, evidence);
    evidence.steps.a2Hwm = {
      first: hwmFirst,
      credentialManifestHashes: {
        lock: credentialLockManifest.manifestHash,
        first: credentialFirst.manifestHash,
      },
      at: timestamp(),
    };
    assertSameCredentialManifest(credentialLockManifest, credentialFirst, evidence);
    await sleep(observationIntervalMs);
    const hwmSecond = readHighWaterMark(db);
    // T07 B-line: the interval between the two HWM observations is
    // measured on the injected clock. A conforming configuration
    // with a sleep that returned early (or a clock that did not
    // advance) must not be mistaken for two observations 60 s
    // apart.
    const hwmObservedForMs = now().getTime() - hwmFirstAtMs;
    tracker.recordHwmObservation(hwmSecond);
    const credentialSecond = readCredentialManifest(db, snapshotId, evidence);
    evidence.steps.a2Hwm.second = hwmSecond;
    evidence.steps.a2Hwm.observedForMs = hwmObservedForMs;
    evidence.steps.a2Hwm.requestedObservationIntervalMs = observationIntervalMs;
    evidence.steps.a2Hwm.credentialManifestHashes.second = credentialSecond.manifestHash;
    evidence.steps.a2Hwm.trackerStatus = tracker.status();
    assertObservationWindowElapsed("A2 HWM", hwmObservedForMs, evidence);
    assertSameCredentialManifest(credentialLockManifest, credentialSecond, evidence);
    // The two observations must each equal the A2 lock receipt's
    // HWM: a write landing anywhere in the drain window moves the
    // HWM and fails the freeze here, before any receipt or bundle
    // is built.
    if (!sameHighWaterMark(hwmFirst, a2LockHighWaterMark) || !sameHighWaterMark(hwmSecond, a2LockHighWaterMark)) {
      throw c1FreezeError(
        "freeze_write_lock_hwm_moved",
        "a write landed during the A2 drain: the high-water mark moved away from the A2 write-lock receipt's HWM — stop and report, do not freeze on a moved HWM",
        evidence,
      );
    }

    // W-114 inference, second leg: completedBatches unchanged
    // across the observation window. W-111/W-112/W-115 are re-read
    // as well: the two reads 60 s apart are the observation window
    // for these ticks, reusing the HWM sleep instead of a second
    // 60 s sleep.
    if (rotationRef) {
      const postWindow = rotationRef.getStatus();
      schedulerJobs["W-114"].postObservationWindow = postWindow;
      if (postWindow.completedBatches !== rotationPreBatches) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-114 rotation completedBatches changed across the observation window (${rotationPreBatches} -> ${postWindow.completedBatches})`, evidence);
      }
      if (postWindow.running !== false || postWindow.timerArmed !== false) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-114 rotation coordinator is not stopped after the observation window: ${JSON.stringify(postWindow)}`, evidence);
      }
    }
    if (commerceRef) {
      const postWindow = commerceRef.getStatus();
      schedulerJobs["W-111"].postObservationWindow = postWindow;
      if (postWindow.timerArmed !== false || postWindow.inFlightSettled !== true) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-111 coin-commerce coordinator is not stopped after the observation window: ${JSON.stringify(postWindow)}`, evidence);
      }
    }
    if (welcomeRef) {
      const postWindow = welcomeRef.getStatus();
      schedulerJobs["W-112"].postObservationWindow = postWindow;
      if (postWindow.activePassSettled !== true || postWindow.timerArmed !== false) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-112 welcome-bonus coordinator is not stopped after the observation window: ${JSON.stringify(postWindow)}`, evidence);
      }
    }
    if (portalRef) {
      const postWindow = portalRef.getTickStatus();
      schedulerJobs["W-115"].postObservationWindow = postWindow;
      if (postWindow.timerArmed !== false || postWindow.tickInFlight !== false) {
        throw c1FreezeError("freeze_scheduler_not_quiesced", `W-115 referral tick is not stopped after the observation window: ${JSON.stringify(postWindow)}`, evidence);
      }
    }

    // ---- A3 (T-4): receipts + bundle ----
    tracker.markSchedulerQuiesced();
    evidence.steps.a3Tracker = { status: tracker.status(), at: timestamp() };
    const writeLock = buildC1WriteLockReceipt(db, { snapshotId, checkpointId, now });
    // The bundle's write-lock receipt is built fresh here (its
    // digest is the one the readiness bundle carries), but it must
    // describe the same frozen state the A2 lock receipt captured:
    // its HWM must still equal the A2 lock receipt's HWM.
    if (!sameHighWaterMark(writeLock.receipt.highWaterMark, a2LockHighWaterMark)) {
      throw c1FreezeError(
        "freeze_write_lock_hwm_moved",
        "a write landed between the A2 drain and the A3 bundle: the fresh write-lock receipt's HWM does not match the A2 write-lock receipt's HWM — stop and report, do not freeze on a moved HWM",
        evidence,
      );
    }
    // N1: the same re-check for the credential manifest — a
    // rotation landing between the A2 drain and the A3 bundle must
    // not leak into the bundle.
    const credentialBundleManifest = readCredentialManifest(db, snapshotId, evidence);
    assertSameCredentialManifest(credentialLockManifest, credentialBundleManifest, evidence);
    const schedulerQuiescence = buildSchedulerQuiescenceReceipt({ snapshotId, evidence: schedulerEvidence });
    const callbackDrain = buildCallbackDrainReceipt({
      snapshotId,
      callbacks: [
        { id: "traffic-accounting-inflight", description: "getInFlightStatus() reads 0 (observations/delta/cumulative)", settled: true },
        { id: "hwm-stable", description: "two high-water-mark observations equal 60 s apart", settled: true },
      ],
    });
    ensureDeltaJournal(db);
    const journalEntries = readJournalEntries(db, { snapshotId });
    const journalHeadSeq = journalEntries.length === 0 ? 0 : Math.max(...journalEntries.map((entry) => entry.seq));
    const manifestSeq = manifestSeqProvider({ snapshotId });
    evidence.steps.a3Journal = { entries: journalEntries.length, headSeq: journalHeadSeq, manifestSeq, at: timestamp() };
    // Dynamic HWM equality — the same invariant
    // buildHwmCompletenessReceipt enforces below: the journal head
    // for this snapshot must equal the latest manifest seq. No
    // round number is assumed: a fresh snapshot (empty journal,
    // manifest 0) passes, a later round with a matching manifest
    // passes, and any gap fails closed.
    if (!Number.isInteger(manifestSeq) || manifestSeq < 0 || journalHeadSeq !== manifestSeq) {
      throw c1FreezeError(
        "freeze_hwm_gap",
        `HWM gap for snapshot ${snapshotId}: journal head seq ${journalHeadSeq} does not match latest manifest seq ${manifestSeq} — stop and report, do not build the HWM receipt`,
        evidence,
      );
    }
    const rowCounts = Object.fromEntries(
      writeLock.receipt.highWaterMark.tables.map((entry) => [entry.table, entry.rowCount]),
    );
    const hwmCompleteness = buildHwmCompletenessReceipt({
      highWaterMark: { seq: journalHeadSeq, snapshotId },
      manifestSeq,
      rowCounts,
      snapshotId,
    });
    // N5: the bundle carries the A3 credential manifest hash so
    // the coordinator's T1 freeze can re-read the live manifest
    // and refuse when a rotation landed after A3.
    const readinessBundle = buildFreezeReadinessBundle({
      snapshotId,
      writeLock,
      schedulerQuiescence,
      callbackDrain,
      hwmCompleteness,
      credentialManifestHash: credentialBundleManifest.manifestHash,
    });
    evidence.steps.a3Receipts = {
      writeLockKind: writeLock.kind,
      schedulerJobs: schedulerQuiescence.jobs.length,
      callbackDrained: callbackDrain.drained,
      hwmSeq: hwmCompleteness.seq,
      credentialManifestHash: credentialBundleManifest.manifestHash,
      bundleHash: readinessBundle.bundleHash,
      at: timestamp(),
    };

    // ---- B (T1): measurement drain, then freeze ----
    let queueLengthBefore = 0;
    let discardedMeasurementEnqueues = 0;
    let coinCommerceStoreAbsent = false;
    if (coinCommerceStore
      && typeof coinCommerceStore.pendingAdsRecoveryEnqueueCount === "function"
      && typeof coinCommerceStore.discardAdsRecoveryEnqueues === "function") {
      queueLengthBefore = coinCommerceStore.pendingAdsRecoveryEnqueueCount();
      discardedMeasurementEnqueues = coinCommerceStore.discardAdsRecoveryEnqueues();
      const queueLengthAfter = coinCommerceStore.pendingAdsRecoveryEnqueueCount();
      evidence.steps.bMeasurementDrain = { queueLengthBefore, discardedMeasurementEnqueues, queueLengthAfter, at: timestamp() };
      if (discardedMeasurementEnqueues !== queueLengthBefore || queueLengthAfter !== 0) {
        throw c1FreezeError(
          "freeze_measurement_drain_mismatch",
          `measurement drain mismatch: queued before ${queueLengthBefore}, discarded ${discardedMeasurementEnqueues}, queued after ${queueLengthAfter}`,
          evidence,
        );
      }
    } else {
      coinCommerceStoreAbsent = true;
      evidence.steps.bMeasurementDrain = { queueLengthBefore: 0, discardedMeasurementEnqueues: 0, queueLengthAfter: 0, storeAbsent: true, at: timestamp() };
    }

    // The freeze itself runs inside an immediate transaction,
    // mirroring openScopedCard9Candidate's coordinator.freeze
    // wrapper (the coordinator nests its own underWriterLock as a
    // savepoint). The global authority row is never touched: the
    // C1 coordinator's transitionWithReceipt only moves the Agent
    // row (platform_agent_writer_authority).
    const result = db.transaction(() => coordinator.freeze({
      readinessBundle,
      coverageMatrix,
      drainTracker: tracker,
      checkpointId,
      outstandingJobs,
      measurementDrain: { queueLengthBefore, discardedMeasurementEnqueues },
    })).immediate();

    // Post-freeze verification (mirrors the drill tool): the Agent
    // row must read FROZEN at confirmed epoch + 1, both receipts
    // must verify, and the coordinator log must verify.
    const authorityAfter = readWriterAuthority(db);
    if (!authorityAfter || authorityAfter.phase !== "FROZEN"
      || authorityAfter.epoch !== authorityBefore.epoch + 1) {
      throw c1FreezeError(
        "freeze_post_freeze_mismatch",
        "post-freeze Agent authority read does not show FROZEN at the live epoch + 1",
        evidence,
      );
    }
    verifyFreezeReceipt(result.freezeReceipt);
    verifyCoordinatorReceipt(db, result.coordinatorReceipt);
    coordinator.verifyLog();

    // Post-freeze fence verification (mirrors the executor's steps
    // D–E). The freeze has already happened, so a mismatch here is
    // recorded as a post-freeze anomaly in the receipt, not thrown:
    // the operator must see it, and the Agent phase is already
    // FROZEN. Step D proves the global freeze still refuses writes
    // after the C1 freeze; step E proves the purge dry-run still
    // plans cleanly.
    const purgeD = parsePurgeReceipt(await runPurgeCli({ dbPath, apply: true }), "D");
    const purgeE = parsePurgeReceipt(await runPurgeCli({ dbPath, apply: false }), "E");
    let postFreezeAnomaly = false;
    const postFreezeChecks = { stepD: purgeD, stepE: purgeE };
    try {
      const parsedD = assertPurgeReceipt(purgeD, { mode: "apply", status: "blocked", exitCode: 20 });
      if (!Array.isArray(parsedD.reasonCodes) || !parsedD.reasonCodes.includes("writer_authority_not_bwh")) {
        throw c1FreezeError("freeze_purge_cli_mismatch", `lead-purge CLI step D blocked without writer_authority_not_bwh: ${JSON.stringify(parsedD.reasonCodes)}`);
      }
    } catch (error) {
      postFreezeAnomaly = true;
      postFreezeChecks.stepDAnomaly = error.message;
    }
    try {
      assertPurgeReceipt(purgeE, { mode: "dry-run", status: "planned", exitCode: 0 });
    } catch (error) {
      postFreezeAnomaly = true;
      postFreezeChecks.stepEAnomaly = error.message;
    }
    evidence.steps.bPostFreeze = { ...postFreezeChecks, anomaly: postFreezeAnomaly, at: timestamp() };

    return {
      schemaVersion: D1_FREEZE_EXECUTION_SCHEMA_VERSION,
      snapshotId,
      checkpointId,
      transitionId: result.transitionId,
      authority: result.authority,
      authorityBefore: { authority: authorityBefore.authority, phase: authorityBefore.phase, epoch: authorityBefore.epoch },
      freezeReceipt: result.freezeReceipt,
      coordinatorReceipt: result.coordinatorReceipt,
      coverageMatrix: {
        counts,
        cutoverBlocked: coverageMatrix.cutoverBlocked,
        matrixDigest: coverageMatrix.matrixDigest,
      },
      readinessBundleHash: readinessBundle.bundleHash,
      measurementDrain: {
        queueLengthBefore,
        discardedMeasurementEnqueues,
        storeAbsent: coinCommerceStoreAbsent,
      },
      executionEvidence: evidence,
      postFreezeAnomaly,
      phaseC: "not-run (snapshot is a separate operator step; issue the C1 snapshot-gate instruction with these receipts after the freeze)",
    };
  }

  return { executeFreeze };
}
