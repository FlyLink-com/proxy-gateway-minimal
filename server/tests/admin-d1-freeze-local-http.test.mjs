// D1 Stage 2 — loopback-only freeze route HTTP tests.
//
// Synthetic-only: in-memory control database, fake schedulers, fake
// clock, injected (immediate) sleeps and stubbed CLI runners. No
// production data, no live BWH/E4, no network.
//
// The fixture mirrors server/tests/admin-d1-freeze-http.test.mjs:
// the loopback route must behave exactly like the admin route once
// the loopback check passes, and must refuse anything else before
// any freeze logic runs.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import Database from "better-sqlite3";

import { createApp } from "../app.mjs";
import { installD1FreezeWiring } from "../start.mjs";
import {
  adminD1FreezeLocalRoutes,
  isLoopbackAddress,
  isLoopbackRequest
} from "../routes/admin-d1-freeze-local.mjs";
import { ensureWriterAuthority, readWriterAuthority } from "../services/platform/single-writer-authority.mjs";
import { ensureCredentialVersionTracking } from "../services/platform/d1-stage2-credential-reconciliation.mjs";
import { createSqliteSubscriptionControlStore } from "../services/platform/subscription-control-db.mjs";
import { createTrafficAccountingService } from "../services/platform/traffic-accounting.mjs";
import { listen } from "./helpers/listen.mjs";

const ROOT_DIR = fileURLToPath(new URL("../../", import.meta.url));
const COOKIE = { Cookie: "gcc_admin_session=valid" };
const ROOT = "/api/admin/platform/d1-freeze-local";
const ADMIN_ROOT = "/api/admin/platform/d1-freeze";
const SNAPSHOT = "s2s-d1-freeze-20261124";

function makeClock() {
  let nowMs = Date.parse("2026-11-24T12:00:00.000Z");
  const now = () => new Date(nowMs);
  return { now, advance(ms) { nowMs += ms; } };
}

function makeCommerceCoordinator() {
  const state = { lifecycle: "running", timerArmed: true, inFlightSettled: false };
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

function makeWelcomeCoordinator() {
  const state = { lifecycle: "running", timerArmed: true, activePassSettled: false };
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

function makeRotationCoordinator() {
  const state = { running: true, completedBatches: 3, failedBatches: 0, failedIntents: 0, timerArmed: true };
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

function makePortalReferrals() {
  const state = { timerArmed: true, tickInFlight: false, lastTickEndedAt: null };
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
  let applyCalls = 0;
  return async ({ apply = false } = {}) => {
    if (!apply) {
      return { command: "stub purge", apply: false, exitCode: 0, stdout: JSON.stringify({ schemaVersion: "1", command: "purge", mode: "dry-run", status: "planned", mutationState: "none", counts: { deletedLeadCount: 0, eligibleLeadCount: 0 }, reasonCodes: [] }), stderr: "", timedOut: false };
    }
    applyCalls += 1;
    if (applyCalls === 1) {
      return { command: "stub purge --apply", apply: true, exitCode: 0, stdout: JSON.stringify({ schemaVersion: "1", command: "purge", mode: "apply", status: "completed", mutationState: "completed", counts: { deletedLeadCount: 0, eligibleLeadCount: 0 }, reasonCodes: [] }), stderr: "", timedOut: false };
    }
    return { command: "stub purge --apply", apply: true, exitCode: 20, stdout: JSON.stringify({ schemaVersion: "1", command: "purge", mode: "apply", status: "blocked", mutationState: "none", counts: {}, reasonCodes: ["writer_authority_not_bwh"] }), stderr: "", timedOut: false };
  };
}

async function stubCheckReferralCliProcess() {
  return { command: "ps -eo pid,args", found: false, matches: [] };
}

function freezeState({ installWiring = true } = {}) {
  const clock = makeClock();
  const database = new Database(":memory:");
  const controlStore = createSqliteSubscriptionControlStore({ database });
  ensureWriterAuthority(database);
  ensureCredentialVersionTracking(database);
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
      coinCommerceCoordinator: makeCommerceCoordinator(),
      coinCommerceDataPackRotationCoordinator: makeRotationCoordinator(),
      registrationWelcomeCoinsWorkerEnabled: true,
      portalRegistrationWelcomeBonusCoordinator: makeWelcomeCoordinator(),
      walletFirstDeferredRuntimeEnabled: true,
      deferredTransitionCoordinator: makeDeferredCoordinator(),
      portalReferralsEnabled: true,
      portalBrowserOrigin: "https://127.0.0.1:3456",
      portalReferrals: makePortalReferrals(),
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

test("loopback status: no session returns 200 and reports the held wiring", async () => {
  await withApp({}, async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}/status`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.wiringInstalled, true);
    assert.equal(body.snapshotId, SNAPSHOT);
    assert.equal(body.authority.phase, "BWH_ACTIVE");
    assert.equal(body.authority.epoch, 1);
    assert.equal(body.schedulerWiring.coinCommerceCoordinator.present, true);
    assert.equal(body.schedulerWiring.rotationCoordinator.present, true);
    assert.equal(body.schedulerWiring.welcomeBonusCoordinator.present, true);
    assert.equal(body.schedulerWiring.portalReferrals.present, true);
    assert.equal(body.checkpointIdDefault, "chk-d1-freeze-20261124");
    // An admin cookie must not change anything: the loopback route
    // does not read the session at all.
    const withCookie = await fetch(`${baseUrl}${ROOT}/status`, { headers: COOKIE });
    assert.equal(withCookie.status, 200);
    assert.equal((await withCookie.json()).snapshotId, SNAPSHOT);
  });
});

test("loopback freeze POST: no session executes the freeze", async () => {
  await withApp({}, async ({ database, baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.transitionId, "T1");
    assert.equal(body.snapshotId, SNAPSHOT);
    assert.equal(body.authority.phase, "FROZEN");
    assert.deepEqual(body.coverageMatrix.counts, { open: 0, fenced: 25, waived: 1, outOfScope: 2 });
    assert.equal(body.postFreezeAnomaly, false);
    assert.equal(typeof body.freezeReceipt.receiptDigest, "string");
    assert.equal(readWriterAuthority(database).phase, "FROZEN");

    // Second freeze in the same process: the authority check fails
    // first (phase is already FROZEN), before any scheduler is
    // touched again.
    const second = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error, "freeze_authority_mismatch");
  });
});

test("loopback freeze POST: bad snapshotId is a 400 validation error", async () => {
  await withApp({}, async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotId: "not-a-snapshot" })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "validation_error");
  });
});

test("loopback freeze POST without installed wiring is a 503", async () => {
  await withApp({ installWiring: false }, async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, "d1_freeze_unavailable");
  });
});

test("loopback predicate: address table", () => {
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

test("non-loopback is a 403 and nothing executes", async () => {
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
  app.use(adminD1FreezeLocalRoutes(state));
  const { server, baseUrl } = await listen(app);
  try {
    const frozen = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(frozen.status, 403);
    assert.equal((await frozen.json()).error, "loopback_required");
    const status = await fetch(`${baseUrl}${ROOT}/status`);
    assert.equal(status.status, 403);
    assert.equal((await status.json()).error, "loopback_required");
    assert.equal(readWriterAuthority(database).phase, "BWH_ACTIVE");
  } finally {
    server.close();
    controlStore.close();
    database.close();
  }
});

test("direct mount without a rewrite executes the freeze (control)", async () => {
  const { database, controlStore, state } = freezeState({});
  const app = express();
  app.use(express.json());
  app.use(adminD1FreezeLocalRoutes(state));
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}${ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).authority.phase, "FROZEN");
    assert.equal(readWriterAuthority(database).phase, "FROZEN");
  } finally {
    server.close();
    controlStore.close();
    database.close();
  }
});

test("admin route without session is still 401", async () => {
  await withApp({}, async ({ baseUrl }) => {
    assert.equal((await fetch(`${baseUrl}${ADMIN_ROOT}/status`)).status, 401);
    assert.equal((await fetch(`${baseUrl}${ADMIN_ROOT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    })).status, 401);
    // The admin route still works with a session: this PR did not
    // change its authorization.
    const res = await fetch(`${baseUrl}${ADMIN_ROOT}/status`, { headers: COOKIE });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).wiringInstalled, true);
  });
});
