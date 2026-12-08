// D1 Stage 2 — loopback-only C1 freeze route HTTP tests.
//
// Synthetic-only: in-memory control database, fake schedulers
// (stopped by default, running in the stop-first test below),
// fake clock, injected (immediate) sleeps and stubbed CLI
// runners. No production data, no live BWH/E4, no network.
//
// The fixture mirrors server/tests/admin-d1-freeze-local-http.test.mjs:
// the C1 route must behave like the loopback route once the
// loopback check passes, and must refuse anything else before any
// freeze logic runs. Differences from the #992 fixture are the
// point of this entry: A1 is stop-first-then-verify (mirroring
// executor A1), the Agent authority row is installed alongside
// the global one, and two credential rows are seeded so the
// credential manifest is non-empty.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import Database from "better-sqlite3";

import { createApp } from "../app.mjs";
import { installD1FreezeWiring } from "../start.mjs";
import {
  adminC1FreezeLocalRoutes,
  isLoopbackAddress,
  isLoopbackRequest
} from "../routes/admin-c1-freeze-local.mjs";
import { ensureWriterAuthority as ensureGlobalWriterAuthority, readWriterAuthority as readGlobalWriterAuthority } from "../services/platform/single-writer-authority.mjs";
import { ensureWriterAuthority as ensureAgentWriterAuthority, readWriterAuthority as readAgentWriterAuthority } from "../services/platform/c1-agent-writer-authority.mjs";
import { readCoordinatorLog } from "../services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";
import { ensureCredentialVersionTracking } from "../services/platform/d1-stage2-credential-reconciliation.mjs";
import { createSqliteSubscriptionControlStore } from "../services/platform/subscription-control-db.mjs";
import { createTrafficAccountingService } from "../services/platform/traffic-accounting.mjs";
import { listen } from "./helpers/listen.mjs";

const ROOT_DIR = fileURLToPath(new URL("../../", import.meta.url));
const COOKIE = { Cookie: "gcc_admin_session=valid" };
const LOCAL_KEY = { "x-freeze-local-key": "synthetic-freeze-local-key-0123456789" };
const ROOT = "/api/admin/platform/c1-freeze-local";
const ADMIN_ROOT = "/api/admin/platform/d1-freeze";
const SNAPSHOT = "s2s-d1-freeze-20261124";

function makeClock() {
  let nowMs = Date.parse("2026-11-24T12:00:00.000Z");
  const now = () => new Date(nowMs);
  return { now, advance(ms) { nowMs += ms; } };
}

// Scheduler fakes: A1 stops them first (mirroring executor
// A1), so each fake's stop() transitions it to stopped; the
// running variant below proves a live scheduler no longer
// refuses the freeze.
function makeStoppedCommerceCoordinator({ running = false } = {}) {
  const state = running
    ? { lifecycle: "running", timerArmed: true, inFlightSettled: false }
    : { lifecycle: "stopped", timerArmed: false, inFlightSettled: true };
  return {
    start() {},
    async stop() {
      state.lifecycle = "stopped";
      state.timerArmed = false;
      state.inFlightSettled = true;
    },
    getStatus() {
      return Object.freeze({ lifecycle: state.lifecycle, timerArmed: state.timerArmed, inFlightSettled: state.inFlightSettled });
    }
  };
}

function makeStoppedWelcomeCoordinator() {
  const state = { lifecycle: "stopped", timerArmed: false, activePassSettled: true };
  return {
    start() {},
    async stop() {
      state.lifecycle = "stopped";
      state.timerArmed = false;
      state.activePassSettled = true;
    },
    getStatus() {
      return Object.freeze({ lifecycle: state.lifecycle, timerArmed: state.timerArmed, activePassSettled: state.activePassSettled });
    }
  };
}

function makeStoppedRotationCoordinator() {
  const state = { running: false, completedBatches: 3, failedBatches: 0, failedIntents: 0, timerArmed: false };
  return {
    start() {},
    stop() { state.running = false; state.timerArmed = false; },
    getStatus() {
      return Object.freeze({ running: state.running, completedBatches: state.completedBatches, failedBatches: state.failedBatches, failedIntents: state.failedIntents, timerArmed: state.timerArmed });
    }
  };
}

function makeDeferredCoordinator() {
  return { start() {}, async stop() {} };
}

function makeStoppedPortalReferrals() {
  const state = { timerArmed: false, tickInFlight: false, lastTickEndedAt: "2026-11-24T11:00:00.000Z" };
  return {
    async stopTick() {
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
    // Post-freeze apply: the frozen authority refuses the write.
    return { command: "stub purge --apply", apply: true, exitCode: 20, stdout: JSON.stringify({ schemaVersion: "1", command: "purge", mode: "apply", status: "blocked", mutationState: "none", counts: {}, reasonCodes: ["writer_authority_not_bwh"] }), stderr: "", timedOut: false };
  };
}

async function stubCheckReferralCliProcess() {
  return { command: "ps -eo pid,args", found: false, matches: [] };
}

function seedCredentials(database) {
  // The credentials table references platform_portal_access_requests
  // (FK enforced by the control store), so seed the requests first.
  // Tracking is installed before the inserts so the version
  // triggers record both rows (mirrors the drill fixture).
  for (const requestId of ["s2s-request-001", "s2s-request-002"]) {
    database.prepare(`insert into platform_portal_access_requests
      (id, portal_user_ref, plan, client_target, duration_days, quantity, status, next_action, prior_trial_state, submitted_at, updated_at)
      values (?, 's2s-user', 'trial', 'clash', 7, 1, 'pending_admin_review', 'review', 'none', '2026-11-24T12:00:00.000Z', '2026-11-24T12:00:00.000Z')`).run(requestId);
    database.prepare(`insert into platform_portal_edge_credentials
      (request_id, edge_channel_ref, edge_credential_ref, edge_material_digest, ordinal)
      values (?, 's2s-channel-a', ?, 'sha256:s2s-synthetic-material', 0)`).run(requestId, `s2s-cred-${requestId.slice(-3)}`);
  }
}

function freezeState({ installWiring = true, commerceRunning = false } = {}) {
  const clock = makeClock();
  const database = new Database(":memory:");
  const controlStore = createSqliteSubscriptionControlStore({ database });
  ensureGlobalWriterAuthority(database);
  ensureCredentialVersionTracking(database);
  seedCredentials(database);
  ensureAgentWriterAuthority(database);
  const state = {
    rootDir: ROOT_DIR,
    host: "127.0.0.1",
    ports: { console: 3456, socks: 1080, httpProxy: 18180 },
    consoleToken: "console-secret",
    proxyConfig: { servers: [], pingHosts: [], nginx: {} },
    services: {
      ssLocal: { status: () => ({ running: false }) },
      httpProxy: { status: () => ({ running: false }) }
    },
    subscriptions: { service: { listTenants: () => [] } },
    security: {
      adminAllowedCidrs: ["127.0.0.1/32"],
      subRateLimit: { windowMs: 60000, max: 30 }
    },
    platform: {
      adminAuthRoutesEnabled: true,
      adminAuthorizationEnabled: true,
      freezeLocalKey: "synthetic-freeze-local-key-0123456789",
      adminAuth: {
        sessionStatus: () => ({ authenticated: false }),
        authenticateCookie: ({ cookieHeader }) => (
          String(cookieHeader || "").includes("gcc_admin_session=valid")
            ? {
              sessionRef: "admin_session_1",
              operatorRef: "portal_user_20260604_001",
              authMethod: "totp",
              status: "active",
              issuedAt: "2026-07-30T00:00:00.000Z",
              expiresAt: "2026-07-30T01:00:00.000Z"
            }
            : null
        )
      },
      controlStore,
      coinsCommerceEnabled: true,
      coinCommerceCoordinator: makeStoppedCommerceCoordinator({ running: commerceRunning }),
      coinCommerceDataPackRotationCoordinator: makeStoppedRotationCoordinator(),
      registrationWelcomeCoinsWorkerEnabled: true,
      portalRegistrationWelcomeBonusCoordinator: makeStoppedWelcomeCoordinator(),
      walletFirstDeferredRuntimeEnabled: true,
      deferredTransitionCoordinator: makeDeferredCoordinator(),
      portalReferralsEnabled: true,
      portalBrowserOrigin: "https://127.0.0.1:3456",
      portalReferrals: makeStoppedPortalReferrals(),
      trafficAccounting: createTrafficAccountingService({ controlStore, nowFn: clock.now }),
      coinCommerceStore: {
        pendingAdsRecoveryEnqueueCount: () => 0,
        discardAdsRecoveryEnqueues: () => 0
      },
      d1FreezeExecutorOptions: {
        now: clock.now,
        sleep: async (ms) => { clock.advance(ms); },
        runPurgeCli: makePurgeStub(),
        checkReferralCliProcess: stubCheckReferralCliProcess,
        dbPath: "s2s-test-control.sqlite"
      },
      c1FreezeLocalOptions: {
        now: clock.now,
        sleep: async (ms) => { clock.advance(ms); },
        runPurgeCli: makePurgeStub(),
        checkReferralCliProcess: stubCheckReferralCliProcess,
        dbPath: "s2s-test-control.sqlite"
      }
    },
    isPortListening: async () => false,
    runCommand: async () => ({ ok: true, stdout: "", stderr: "", code: 0, timedOut: false })
  };
  if (installWiring) {
    installD1FreezeWiring(state, { logger: { log() {}, warn() {} }, now: clock.now });
  }
  return { database, controlStore, state, clock };
}

async function withApp(setup, fn) {
  const { database, controlStore, state } = freezeState(setup);
  const { server, baseUrl } = await listen(createApp(state));
  try {
    return await fn({ database, controlStore, state, baseUrl });
  } finally {
    server.close();
    controlStore.close();
    database.close();
  }
}

test("c1 loopback status: no session returns 200 and reports the held wiring", async () => {
  await withApp({}, async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}/status`, { headers: LOCAL_KEY });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.wiringInstalled, true);
    assert.equal(body.agentAuthority.phase, "BWH_ACTIVE");
    assert.equal(body.agentAuthority.epoch, 1);
    assert.equal(body.schedulerRefs.coinCommerceCoordinator, true);
    assert.equal(body.schedulerRefs.rotationCoordinator, true);
    assert.equal(body.schedulerRefs.welcomeBonusCoordinator, true);
    assert.equal(body.schedulerRefs.portalReferrals, true);
    assert.equal(body.trafficAccountingPresent, true);
    assert.equal(body.c1LogTables.coordinator, false);
    assert.equal(body.c1LogTables.snapshotGate, false);
    // An admin cookie must not change anything: the loopback route
    // does not read the session at all.
    const withCookie = await fetch(`${baseUrl}${ROOT}/status`, { headers: { ...COOKIE, ...LOCAL_KEY } });
    assert.equal(withCookie.status, 200);
    assert.equal((await withCookie.json()).agentAuthority.phase, "BWH_ACTIVE");
  });
});

test("c1 loopback freeze POST: no session executes the C1 freeze", async () => {
  await withApp({}, async ({ database, baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...LOCAL_KEY },
      body: JSON.stringify({ snapshotId: SNAPSHOT })
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.transitionId, "T1");
    assert.equal(body.snapshotId, SNAPSHOT);
    assert.equal(body.checkpointId, "chk-d1-freeze-20261124");
    assert.equal(body.authority.phase, "FROZEN");
    assert.equal(body.authority.epoch, 2);
    assert.deepEqual(body.authorityBefore, { authority: "BWH", phase: "BWH_ACTIVE", epoch: 1 });
    assert.deepEqual(body.coverageMatrix.counts, { open: 0, fenced: 25, waived: 1, outOfScope: 2 });
    assert.equal(body.postFreezeAnomaly, false);
    assert.equal(typeof body.freezeReceipt.receiptDigest, "string");
    // B4-F1: the C1 freeze receipt records the pre-freeze epoch.
    assert.equal(body.freezeReceipt.epoch, 1);
    assert.equal(readAgentWriterAuthority(database).phase, "FROZEN");
    assert.equal(readAgentWriterAuthority(database).epoch, 2);
    // The global row is never touched by the C1 freeze.
    assert.equal(readGlobalWriterAuthority(database).phase, "BWH_ACTIVE");
    assert.equal(readGlobalWriterAuthority(database).epoch, 1);
    // One C1 T1 log entry, Agent epoch 1 → 2.
    const log = readCoordinatorLog(database);
    assert.equal(log.length, 1);
    assert.equal(log[0].transitionId, "T1");
    assert.equal(log[0].fromEpoch, 1);
    assert.equal(log[0].toEpoch, 2);
    assert.equal(log[0].gateRefs.freezeReceiptDigest, body.freezeReceipt.receiptDigest);
    // The status endpoint now reports the C1 log tables as present.
    const status = await fetch(`${baseUrl}${ROOT}/status`, { headers: LOCAL_KEY });
    assert.equal(status.status, 200);
    const statusBody = await status.json();
    assert.equal(statusBody.agentAuthority.phase, "FROZEN");
    assert.equal(statusBody.c1LogTables.coordinator, true);
    assert.equal(statusBody.c1LogTables.snapshotGate, true);

    // Second freeze in the same process: the authority check fails
    // first (phase is already FROZEN), before any scheduler is
    // touched again.
    const second = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...LOCAL_KEY },
      body: JSON.stringify({ snapshotId: SNAPSHOT })
    });
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error, "freeze_authority_mismatch");
  });
});

test("c1 loopback freeze POST: a running coin-commerce coordinator is stopped first and the freeze succeeds", async () => {
  await withApp({ commerceRunning: true }, async ({ database, baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...LOCAL_KEY },
      body: JSON.stringify({ snapshotId: SNAPSHOT })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.transitionId, "T1");
    assert.equal(body.authority.phase, "FROZEN");
    assert.equal(body.authority.epoch, 2);
    assert.equal(body.executionEvidence.steps.a1SchedulerJobs["W-111"].pre.timerArmed, true);
    assert.equal(body.executionEvidence.steps.a1SchedulerJobs["W-111"].post.timerArmed, false);
    assert.equal(readAgentWriterAuthority(database).phase, "FROZEN");
  });
});

test("c1 loopback freeze POST: bad snapshotId is a 400 validation error", async () => {
  await withApp({}, async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...LOCAL_KEY },
      body: JSON.stringify({ snapshotId: "not-a-snapshot" })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "validation_error");
  });
});

test("c1 loopback freeze POST: missing snapshotId is a 400 validation error", async () => {
  await withApp({}, async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...LOCAL_KEY },
      body: "{}"
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "validation_error");
  });
});

test("c1 loopback freeze POST without installed wiring is a 503", async () => {
  await withApp({ installWiring: false }, async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...LOCAL_KEY },
      body: JSON.stringify({ snapshotId: SNAPSHOT })
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, "d1_freeze_unavailable");
  });
});

test("c1 loopback predicate: address table", () => {
  const cases = [
    ["127.0.0.1", true],
    ["::1", true],
    ["::ffff:127.0.0.1", true],
    ["127.0.0.2", false],
    ["127.1.2.3", false],
    ["10.0.0.1", false],
    ["192.168.1.1", false],
    ["203.0.113.7", false],
    ["::ffff:127.0.0.2", false],
    ["", false],
    ["not-an-ip", false]
  ];
  for (const [address, expected] of cases) {
    assert.equal(isLoopbackAddress(address), expected, address);
    assert.equal(
      isLoopbackRequest({ socket: { remoteAddress: address } }),
      expected,
      `request from ${address}`
    );
  }
  assert.equal(isLoopbackRequest({ socket: {} }), false);
  assert.equal(isLoopbackRequest({}), false);
});

test("c1 non-loopback is a 403 and nothing executes", async () => {
  const { database, controlStore, state } = freezeState({});
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, "remoteAddress", {
      value: "203.0.113.7",
      configurable: true
    });
    next();
  });
  app.use(adminC1FreezeLocalRoutes(state));
  const { server, baseUrl } = await listen(app);
  try {
    const frozen = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...LOCAL_KEY },
      body: JSON.stringify({ snapshotId: SNAPSHOT })
    });
    assert.equal(frozen.status, 403);
    assert.equal((await frozen.json()).error, "loopback_required");
    const status = await fetch(`${baseUrl}${ROOT}/status`, { headers: LOCAL_KEY });
    assert.equal(status.status, 403);
    assert.equal((await status.json()).error, "loopback_required");
    assert.equal(readAgentWriterAuthority(database).phase, "BWH_ACTIVE");
  } finally {
    server.close();
    controlStore.close();
    database.close();
  }
});

test("c1 direct mount without a rewrite executes the freeze (control)", async () => {
  const { database, controlStore, state } = freezeState({});
  const app = express();
  app.use(express.json());
  app.use(adminC1FreezeLocalRoutes(state));
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...LOCAL_KEY },
      body: JSON.stringify({ snapshotId: SNAPSHOT })
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).authority.phase, "FROZEN");
    assert.equal(readAgentWriterAuthority(database).phase, "FROZEN");
  } finally {
    server.close();
    controlStore.close();
    database.close();
  }
});

test("c1 admin route without session is still 401", async () => {
  await withApp({}, async ({ baseUrl }) => {
    assert.equal((await fetch(`${baseUrl}${ADMIN_ROOT}/status`)).status, 401);
    assert.equal((await fetch(`${baseUrl}${ADMIN_ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: SNAPSHOT })
    })).status, 401);
    // The admin route still works with a session: this PR did not
    // change its authorization.
    const res = await fetch(`${baseUrl}${ADMIN_ROOT}/status`, { headers: COOKIE });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).wiringInstalled, true);
  });
});

test("loopback without the local key is refused (reverse-proxy anonymous case)", async () => {
  await withApp({}, async ({ database, baseUrl }) => {
    const status = await fetch(`${baseUrl}${ROOT}/status`);
    assert.equal(status.status, 403);
    assert.equal((await status.json()).error, "freeze_local_key_required");
    const proxied = await fetch(`${baseUrl}${ROOT}/status`, {
      headers: { ...LOCAL_KEY, "X-Forwarded-For": "203.0.113.7" }
    });
    assert.equal(proxied.status, 403);
    assert.equal((await proxied.json()).error, "freeze_local_key_required");
    assert.equal(readAgentWriterAuthority(database).phase, "BWH_ACTIVE");
  });
});
