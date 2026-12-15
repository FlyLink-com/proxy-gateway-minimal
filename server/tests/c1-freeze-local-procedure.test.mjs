// C1 Stage 2 — C1 freeze procedure unit tests (no HTTP layer).
//
// Synthetic-only: in-memory control database, fake schedulers
// (stopped, running, and un-stoppable variants), fake clock,
// injected (immediate) sleeps and stubbed CLI runners. No
// production data, no live BWH/E4, no network.
//
// These tests cover the refusal paths the HTTP test cannot reach
// without a mid-freeze write: drain pending, HWM moved, scheduler
// that will not stop, credential manifest moved, snapshot gate
// not idle. The happy path is covered here at the procedure level
// and again over HTTP in admin-c1-freeze-local-http.test.mjs.
//
// A1 is stop-first-then-verify (mirroring executor A1): a running
// scheduler is stopped here and the freeze proceeds; only a
// scheduler that stays armed after stop() — or whose stop()
// throws — refuses the freeze.
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

import { createFreezeDrainCoordinator, issueSnapshotGateLogEntry, readCoordinatorLog } from "../services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";
import { createC1FreezeLocalProcedure } from "../services/platform/c1/c1-freeze-local-procedure.mjs";
import { ensureWriterAuthority as ensureGlobalWriterAuthority, readWriterAuthority as readGlobalWriterAuthority } from "../services/platform/single-writer-authority.mjs";
import { ensureWriterAuthority as ensureAgentWriterAuthority, readWriterAuthority as readAgentWriterAuthority } from "../services/platform/c1-agent-writer-authority.mjs";
import { ensureCredentialVersionTracking } from "../services/platform/d1-stage2-credential-reconciliation.mjs";
import { createSqliteSubscriptionControlStore } from "../services/platform/subscription-control-db.mjs";

const SNAPSHOT = "s2s-d1-freeze-20261124";

function makeClock() {
  let nowMs = Date.parse("2026-11-24T12:00:00.000Z");
  const now = () => new Date(nowMs);
  return { now, advance(ms) { nowMs += ms; } };
}

function makeStoppedCommerceCoordinator({ running = false, stopBehavior = "stops" } = {}) {
  const state = running
    ? { lifecycle: "running", timerArmed: true, inFlightSettled: false }
    : { lifecycle: "stopped", timerArmed: false, inFlightSettled: true };
  return {
    start() {},
    async stop() {
      if (stopBehavior === "throws") {
        const error = new Error("test commerce stop failed");
        error.code = "test_coordinator_stop_failed";
        throw error;
      }
      if (stopBehavior === "noop") return;
      state.lifecycle = "stopped";
      state.timerArmed = false;
      state.inFlightSettled = true;
    },
    getStatus() {
      return Object.freeze({ lifecycle: state.lifecycle, timerArmed: state.timerArmed, inFlightSettled: state.inFlightSettled });
    }
  };
}

function makeStoppedWelcomeCoordinator({ running = false, stopBehavior = "stops" } = {}) {
  const state = running
    ? { lifecycle: "running", timerArmed: true, activePassSettled: false }
    : { lifecycle: "stopped", timerArmed: false, activePassSettled: true };
  return {
    start() {},
    async stop() {
      if (stopBehavior === "throws") {
        const error = new Error("test welcome stop failed");
        error.code = "test_coordinator_stop_failed";
        throw error;
      }
      if (stopBehavior === "noop") return;
      state.lifecycle = "stopped";
      state.timerArmed = false;
      state.activePassSettled = true;
    },
    getStatus() {
      return Object.freeze({ lifecycle: state.lifecycle, timerArmed: state.timerArmed, activePassSettled: state.activePassSettled });
    }
  };
}

function makeStoppedRotationCoordinator({ running = false, stopBehavior = "stops" } = {}) {
  const state = running
    ? { running: true, completedBatches: 3, failedBatches: 0, failedIntents: 0, timerArmed: true }
    : { running: false, completedBatches: 3, failedBatches: 0, failedIntents: 0, timerArmed: false };
  return {
    start() {},
    stop() {
      if (stopBehavior === "throws") {
        const error = new Error("test rotation stop failed");
        error.code = "test_coordinator_stop_failed";
        throw error;
      }
      if (stopBehavior === "noop") return;
      state.running = false; state.timerArmed = false;
    },
    getStatus() {
      return Object.freeze({ running: state.running, completedBatches: state.completedBatches, failedBatches: state.failedBatches, failedIntents: state.failedIntents, timerArmed: state.timerArmed });
    }
  };
}

function makeDeferredCoordinator() {
  return { start() {}, async stop() {} };
}

function makeStoppedPortalReferrals({ armed = false, stopBehavior = "stops" } = {}) {
  const state = armed
    ? { timerArmed: true, tickInFlight: false, lastTickEndedAt: "2026-11-24T11:00:00.000Z" }
    : { timerArmed: false, tickInFlight: false, lastTickEndedAt: "2026-11-24T11:00:00.000Z" };
  return {
    async stopTick() {
      if (stopBehavior === "throws") {
        const error = new Error("test portal stop failed");
        error.code = "test_coordinator_stop_failed";
        throw error;
      }
      if (stopBehavior === "noop") {
        return Object.freeze({ timerClearedAt: null, lastTickEndedAt: state.lastTickEndedAt, tickInFlight: state.tickInFlight });
      }
      state.timerArmed = false;
      state.tickInFlight = false;
      return Object.freeze({ timerClearedAt: "2026-11-24T12:00:00.000Z", lastTickEndedAt: state.lastTickEndedAt, tickInFlight: false });
    },
    getTickStatus() {
      return Object.freeze({ timerArmed: state.timerArmed, tickInFlight: state.tickInFlight, lastTickEndedAt: state.lastTickEndedAt });
    }
  };
}

function makePurgeStub() {
  return async ({ apply = false } = {}) => {
    if (!apply) {
      return { command: "stub purge", apply: false, exitCode: 0, stdout: JSON.stringify({ schemaVersion: "1", command: "purge", mode: "dry-run", status: "planned", mutationState: "none", counts: { deletedLeadCount: 0, eligibleLeadCount: 0 }, reasonCodes: [] }), stderr: "", timedOut: false };
    }
    return { command: "stub purge --apply", apply: true, exitCode: 20, stdout: JSON.stringify({ schemaVersion: "1", command: "purge", mode: "apply", status: "blocked", mutationState: "none", counts: {}, reasonCodes: ["writer_authority_not_bwh"] }), stderr: "", timedOut: false };
  };
}

async function stubCheckReferralCliProcess() {
  return { command: "ps -eo pid,args", found: false, matches: [] };
}

function seedCredentials(database) {
  for (const requestId of ["s2s-request-001", "s2s-request-002"]) {
    database.prepare(`insert into platform_portal_access_requests
      (id, portal_user_ref, plan, client_target, duration_days, quantity, status, next_action, prior_trial_state, submitted_at, updated_at)
      values (?, 's2s-user', 'trial', 'clash', 7, 1, 'pending_admin_review', 'review', 'none', '2026-11-24T12:00:00.000Z', '2026-11-24T12:00:00.000Z')`).run(requestId);
    database.prepare(`insert into platform_portal_edge_credentials
      (request_id, edge_channel_ref, edge_credential_ref, edge_material_digest, ordinal)
      values (?, 's2s-channel-a', ?, 'sha256:s2s-synthetic-material', 0)`).run(requestId, `s2s-cred-${requestId.slice(-3)}`);
  }
}

function setup({
  commerceRunning = false,
  commerceStopBehavior = "stops",
  welcomeRunning = false,
  welcomeStopBehavior = "stops",
  rotationRunning = false,
  rotationStopBehavior = "stops",
  portalArmed = false,
  portalStopBehavior = "stops",
  inflight = { inFlightObservations: 0, inFlightDeltaSampleWrites: 0, inFlightCumulativeSampleWrites: 0, quiesced: true },
  onSleep = null,
} = {}) {
  const clock = makeClock();
  const database = new Database(":memory:");
  const controlStore = createSqliteSubscriptionControlStore({ database });
  ensureGlobalWriterAuthority(database);
  ensureCredentialVersionTracking(database);
  seedCredentials(database);
  ensureAgentWriterAuthority(database);
  // A probe table for the HWM-moved test: any insert into a
  // non-excluded table moves the HWM.
  database.exec("create table c1_test_probe (id integer primary key, v text not null)");
  const scheduler = {
    coinCommerceCoordinator: makeStoppedCommerceCoordinator({ running: commerceRunning, stopBehavior: commerceStopBehavior }),
    welcomeBonusCoordinator: makeStoppedWelcomeCoordinator({ running: welcomeRunning, stopBehavior: welcomeStopBehavior }),
    rotationCoordinator: makeStoppedRotationCoordinator({ running: rotationRunning, stopBehavior: rotationStopBehavior }),
    portalReferrals: makeStoppedPortalReferrals({ armed: portalArmed, stopBehavior: portalStopBehavior }),
  };
  const coordinator = createFreezeDrainCoordinator(database, { snapshotId: SNAPSHOT, now: clock.now, scheduler });
  const sleep = async (ms) => {
    if (onSleep) await onSleep(database);
    clock.advance(ms);
  };
  const procedure = createC1FreezeLocalProcedure({
    db: database,
    coordinator,
    deferredSnapshot: makeDeferredCoordinator(),
    trafficAccounting: { getInFlightStatus: () => ({ ...inflight }) },
    coinCommerceStore: {
      pendingAdsRecoveryEnqueueCount: () => 0,
      discardAdsRecoveryEnqueues: () => 0,
    },
    dbPath: "s2s-test-control.sqlite",
    schedulerEnabled: { coinCommerce: true, welcomeBonus: true, rotation: true, deferred: true, portalReferrals: true },
    rotationCreation: { coinsCommerceEnabled: true, dataPackMaterialEscrowPresent: false, platformFieldPresent: true },
    now: clock.now,
    sleep,
    runPurgeCli: makePurgeStub(),
    checkReferralCliProcess: stubCheckReferralCliProcess,
  });
  return { database, controlStore, coordinator, procedure, clock };
}

test("c1 procedure: happy path freezes the Agent row only", async () => {
  const { database, controlStore, procedure } = setup();
  try {
    const result = await procedure.executeFreeze({ snapshotId: SNAPSHOT });
    assert.equal(result.transitionId, "T1");
    assert.equal(result.snapshotId, SNAPSHOT);
    assert.equal(result.checkpointId, "chk-d1-freeze-20261124");
    assert.equal(result.authority.phase, "FROZEN");
    assert.equal(result.authority.epoch, 2);
    assert.deepEqual(result.authorityBefore, { authority: "BWH", phase: "BWH_ACTIVE", epoch: 1 });
    assert.deepEqual(result.coverageMatrix.counts, { open: 0, fenced: 25, waived: 1, outOfScope: 2 });
    assert.equal(result.freezeReceipt.epoch, 1);
    assert.equal(result.postFreezeAnomaly, false);
    assert.equal(readAgentWriterAuthority(database).phase, "FROZEN");
    assert.equal(readAgentWriterAuthority(database).epoch, 2);
    assert.equal(readGlobalWriterAuthority(database).phase, "BWH_ACTIVE");
    assert.equal(readGlobalWriterAuthority(database).epoch, 1);
    const log = readCoordinatorLog(database);
    assert.equal(log.length, 1);
    assert.equal(log[0].transitionId, "T1");
    assert.equal(log[0].toEpoch, 2);
    // All eleven scheduler jobs carry live evidence.
    const jobs = result.executionEvidence.steps.a1SchedulerJobs;
    for (const id of ["W-111", "W-112", "W-113", "W-114", "W-115", "W-116", "W-117", "W-118", "W-119", "W-120", "METERING"]) {
      assert.equal(jobs[id] !== undefined, true, id);
    }
    assert.equal(result.executionEvidence.steps.a2Hwm.observedForMs, 60000);
  } finally {
    controlStore.close();
    database.close();
  }
});

test("c1 procedure: in-flight work refuses with freeze_drain_pending", async () => {
  const { database, controlStore, procedure } = setup({
    inflight: { inFlightObservations: 1, inFlightDeltaSampleWrites: 0, inFlightCumulativeSampleWrites: 0, quiesced: false },
  });
  try {
    await assert.rejects(
      () => procedure.executeFreeze({ snapshotId: SNAPSHOT }),
      (error) => {
        assert.equal(error.code, "freeze_drain_pending");
        assert.equal(error.executionEvidence.steps.a2Inflight.reads.length > 1, true);
        return true;
      },
    );
    assert.equal(readAgentWriterAuthority(database).phase, "BWH_ACTIVE");
  } finally {
    controlStore.close();
    database.close();
  }
});

test("c1 procedure: a write landing in the drain window refuses with freeze_write_lock_hwm_moved", async () => {
  const { database, controlStore, procedure } = setup({
    onSleep: async (db) => {
      db.prepare("insert into c1_test_probe (id, v) values (1, 'moved')").run();
    },
  });
  try {
    await assert.rejects(
      () => procedure.executeFreeze({ snapshotId: SNAPSHOT }),
      (error) => {
        assert.equal(error.code, "freeze_write_lock_hwm_moved");
        return true;
      },
    );
    assert.equal(readAgentWriterAuthority(database).phase, "BWH_ACTIVE");
  } finally {
    controlStore.close();
    database.close();
  }
});

test("c1 procedure: a running coin-commerce coordinator is stopped first and the freeze proceeds", async () => {
  const { database, controlStore, procedure } = setup({ commerceRunning: true });
  try {
    const result = await procedure.executeFreeze({ snapshotId: SNAPSHOT });
    assert.equal(result.transitionId, "T1");
    assert.equal(result.authority.phase, "FROZEN");
    assert.equal(result.authority.epoch, 2);
    // A1 stopped it first: the job carries the stop timestamps
    // and the post-stop state, not a verify-only observation.
    const job = result.executionEvidence.steps.a1SchedulerJobs["W-111"];
    assert.equal(job.pre.timerArmed, true);
    assert.equal(typeof job.stopCalledAt, "string");
    assert.equal(typeof job.stopResolvedAt, "string");
    assert.equal(job.post.timerArmed, false);
    assert.equal(job.post.inFlightSettled, true);
    assert.equal(readAgentWriterAuthority(database).phase, "FROZEN");
  } finally {
    controlStore.close();
    database.close();
  }
});

test("c1 procedure: running welcome-bonus, rotation and portal schedulers are stopped first and the freeze proceeds", async () => {
  const { database, controlStore, procedure } = setup({
    welcomeRunning: true,
    rotationRunning: true,
    portalArmed: true,
  });
  try {
    const result = await procedure.executeFreeze({ snapshotId: SNAPSHOT });
    assert.equal(result.transitionId, "T1");
    assert.equal(result.authority.phase, "FROZEN");
    assert.equal(result.authority.epoch, 2);
    const jobs = result.executionEvidence.steps.a1SchedulerJobs;
    assert.equal(jobs["W-112"].pre.timerArmed, true);
    assert.equal(jobs["W-112"].post.timerArmed, false);
    assert.equal(jobs["W-114"].pre.running, true);
    assert.equal(jobs["W-114"].post.running, false);
    assert.equal(jobs["W-115"].pre.timerArmed, true);
    assert.equal(jobs["W-115"].post.timerArmed, false);
    assert.equal(readAgentWriterAuthority(database).phase, "FROZEN");
  } finally {
    controlStore.close();
    database.close();
  }
});

test("c1 procedure: a scheduler that stays armed after stop() refuses with freeze_scheduler_not_quiesced", async () => {
  const { database, controlStore, procedure } = setup({ commerceRunning: true, commerceStopBehavior: "noop" });
  try {
    await assert.rejects(
      () => procedure.executeFreeze({ snapshotId: SNAPSHOT }),
      (error) => {
        assert.equal(error.code, "freeze_scheduler_not_quiesced");
        return true;
      },
    );
    assert.equal(readAgentWriterAuthority(database).phase, "BWH_ACTIVE");
  } finally {
    controlStore.close();
    database.close();
  }
});

test("c1 procedure: a scheduler whose stop() throws still refuses the freeze", async () => {
  const { database, controlStore, procedure } = setup({ commerceRunning: true, commerceStopBehavior: "throws" });
  try {
    await assert.rejects(
      () => procedure.executeFreeze({ snapshotId: SNAPSHOT }),
      (error) => {
        // The stop() error propagates (same as the PLATFORM
        // executor: no wrapping) — the freeze does not proceed.
        assert.equal(error.code, "test_coordinator_stop_failed");
        return true;
      },
    );
    assert.equal(readAgentWriterAuthority(database).phase, "BWH_ACTIVE");
  } finally {
    controlStore.close();
    database.close();
  }
});

test("c1 procedure: a credential rotation in the drain window refuses with freeze_credential_version_moved", async () => {
  const { database, controlStore, procedure } = setup({
    onSleep: async (db) => {
      db.prepare("update platform_portal_edge_credentials set edge_material_digest = 'sha256:s2s-rotated-material' where request_id = 's2s-request-001'").run();
    },
  });
  try {
    await assert.rejects(
      () => procedure.executeFreeze({ snapshotId: SNAPSHOT }),
      (error) => {
        assert.equal(error.code, "freeze_credential_version_moved");
        return true;
      },
    );
    assert.equal(readAgentWriterAuthority(database).phase, "BWH_ACTIVE");
  } finally {
    controlStore.close();
    database.close();
  }
});

test("c1 procedure: an existing snapshot-gate instruction refuses with freeze_snapshot_gate_busy", async () => {
  const { database, controlStore, procedure } = setup();
  try {
    issueSnapshotGateLogEntry(database, {
      kind: "instruction",
      snapshotId: SNAPSHOT,
      checkpointId: "chk-d1-freeze-20261124",
      freezeReceiptDigest: "0".repeat(64),
      operatorRef: "test",
      windowStart: "2026-11-24T12:00:00.000Z",
      windowEnd: "2026-11-24T14:00:00.000Z",
    });
    await assert.rejects(
      () => procedure.executeFreeze({ snapshotId: SNAPSHOT }),
      (error) => {
        assert.equal(error.code, "freeze_snapshot_gate_busy");
        return true;
      },
    );
    assert.equal(readAgentWriterAuthority(database).phase, "BWH_ACTIVE");
  } finally {
    controlStore.close();
    database.close();
  }
});
