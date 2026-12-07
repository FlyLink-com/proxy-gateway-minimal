// D1 Stage 2 — loopback-only C1 freeze execution entry point (C1 cutover supplement).
//
// POST /api/admin/platform/c1-freeze-local executes the C1 freeze
// (Agent writer authority BWH_ACTIVE/1 → FROZEN/2) in-process via
// the C1 freeze coordinator and the C1 freeze procedure
// (server/services/platform/c1/c1-freeze-local-procedure.mjs). GET
// /api/admin/platform/c1-freeze-local/status reports the held wiring
// the same way, so the operator can verify the wiring before
// freezing.
//
// This is the C1 counterpart of /api/admin/platform/d1-freeze-local
// (PR #992): the same loopback-only authorization, the same body
// contract, the same error mapping — but it constructs a C1
// coordinator from the same held wiring and freezes the Agent row,
// never the global row. The PLATFORM freeze (global FROZEN/16)
// already ran; this entry supplies the missing C1 freeze (Agent
// 1 → FROZEN/2) with its own C1 receipt and C1 T1 log entry.
//
// Authorization is loopback only: the caller must connect from the
// local machine (127.0.0.1 or ::1). No admin session is required and
// no admin capability is checked. Anything else is refused 403 with
// `loopback_required` before any freeze logic runs.
//
// The loopback check reads req.socket.remoteAddress directly and
// never reads X-Forwarded-For: a forwarded header can never confer
// loopback identity, whatever the trusted-proxy configuration says.
// The check reuses createIpAllowlist(DEFAULT_ADMIN_ALLOWED_CIDRS)
// (127.0.0.1 and ::1, exact match after normalization, so
// ::ffff:127.0.0.1 is loopback and 127.0.0.2 is not).
//
// Known limitation, inherited from #992 and NOT fixed here (separate
// P1 fix line): if a public Admin HTTPS reverse proxy connects to
// the app via loopback, external requests also arrive with
// remoteAddress 127.0.0.1 and pass this check. Do not rely on this
// route while the app is reachable through such a proxy.
//
// These paths must stay listed in ADMIN_CAPABILITY_PROTECTED_PATHS
// (server/app.mjs): they are public to the console-token gate, so a
// session-less loopback request reaches this router instead of
// getting 401 before it. Authorization is the loopback check itself,
// not the console token.
//
// The body contract is identical to the admin route: the same
// validation (shared validateD1FreezeBody) and the same error
// responses (shared sendD1FreezeError). The body may only carry
// snapshotId, checkpointId, outstandingJobs and the optional T-0
// checklist line. snapshotId is REQUIRED here: there is no held C1
// coordinator to default from, and the supplement reuses the
// production snapshot id of the snapshot file that already exists
// (the C1 coordinator itself does not refuse reuse; only the
// PLATFORM executor's A0 does, and this entry does not use it).
// checkpointId defaults to deriveFreezeCheckpointId(snapshotId).
// A different snapshot id constructs a fresh C1 coordinator from
// the same held wiring — the held wiring itself is never mutated.

import { Router } from "express";
import {
  DEFAULT_ADMIN_ALLOWED_CIDRS,
  createIpAllowlist,
  normalizeIpAddress
} from "../services/ip-address.mjs";
import { createFreezeDrainCoordinator } from "../services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";
import { createC1FreezeLocalProcedure } from "../services/platform/c1/c1-freeze-local-procedure.mjs";
import { readWriterAuthority } from "../services/platform/c1-agent-writer-authority.mjs";
import {
  sendD1FreezeError,
  validateD1FreezeBody
} from "./admin-d1-freeze.mjs";

const PATH = "/api/admin/platform/c1-freeze-local";

export const isLoopbackAddress = createIpAllowlist(DEFAULT_ADMIN_ALLOWED_CIDRS);

export function isLoopbackRequest(req) {
  return isLoopbackAddress(normalizeIpAddress(req.socket?.remoteAddress || ""));
}

function requireLoopback(req, res, next) {
  if (isLoopbackRequest(req)) {
    next();
    return;
  }
  res.status(403).json({ error: "loopback_required" });
}

function tableExists(db, table) {
  try {
    const row = db.prepare("select count(*) as n from sqlite_master where type = 'table' and name = ?").get(table);
    return row?.n === 1;
  } catch {
    return false;
  }
}

export function adminC1FreezeLocalRoutes(state) {
  const router = Router();
  if (state?.platform?.adminAuthorizationEnabled !== true) return router;

  router.use(PATH, (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  // Pure reads only: this endpoint never constructs a C1
  // coordinator (it has no snapshotId to construct with, and
  // construction would create the C1 log tables as a side effect).
  // It reports the held wiring, the live Agent authority row, and
  // whether the C1 log tables exist yet.
  router.get(`${PATH}/status`, requireLoopback, (_req, res) => {
    res.set("Cache-Control", "no-store");
    const wiring = state.platform?.d1FreezeWiring;
    if (!wiring?.db) {
      res.status(503).json({
        schemaVersion: "d1-freeze-execution/v1",
        wiringInstalled: false,
        error: "d1_freeze_unavailable",
        message: "freeze wiring is not installed in this process"
      });
      return;
    }
    let authority = null;
    let authorityError = null;
    try {
      authority = readWriterAuthority(wiring.db);
    } catch (error) {
      authorityError = error?.code || "authority_unreadable";
    }
    const scheduler = wiring.scheduler ?? {};
    res.json({
      schemaVersion: "d1-freeze-execution/v1",
      wiringInstalled: true,
      agentAuthority: authority,
      authorityError,
      schedulerRefs: {
        coinCommerceCoordinator: scheduler.coinCommerceCoordinator != null,
        welcomeBonusCoordinator: scheduler.welcomeBonusCoordinator != null,
        rotationCoordinator: scheduler.rotationCoordinator != null,
        portalReferrals: scheduler.portalReferrals != null
      },
      trafficAccountingPresent: wiring.trafficAccounting != null,
      coinCommerceStorePresent: wiring.coinCommerceStore != null,
      dbPathPresent: typeof wiring.dbPath === "string" && wiring.dbPath.length > 0,
      c1LogTables: {
        coordinator: tableExists(wiring.db, "d1_agent_freeze_drain_coordinator_log"),
        snapshotGate: tableExists(wiring.db, "d1_agent_snapshot_gate_log")
      },
      note: "C1 freeze entry: no held C1 coordinator; POST constructs one per request from the held wiring with the body's snapshotId (required)."
    });
  });

  router.post(PATH, requireLoopback, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const wiring = state.platform?.d1FreezeWiring;
    if (!wiring?.db) {
      res.status(503).json({
        error: "d1_freeze_unavailable",
        message: "freeze wiring is not installed in this process"
      });
      return;
    }
    const validationError = validateD1FreezeBody(req.body);
    if (validationError) {
      res.status(400).json({ error: "validation_error", message: validationError });
      return;
    }
    const input = req.body && typeof req.body === "object" ? req.body : {};
    if (typeof input.snapshotId !== "string" || input.snapshotId.length === 0) {
      res.status(400).json({ error: "validation_error", message: "snapshotId is required for the C1 freeze entry (no held C1 coordinator to default from)" });
      return;
    }
    try {
      const options = state.platform.c1FreezeLocalOptions ?? {};
      const coordinator = createFreezeDrainCoordinator(wiring.db, {
        snapshotId: input.snapshotId,
        ...(options.now ? { now: options.now } : {}),
        scheduler: wiring.scheduler ?? null
      });
      const procedure = createC1FreezeLocalProcedure({
        db: wiring.db,
        coordinator,
        deferredSnapshot: wiring.deferredSnapshot ?? null,
        trafficAccounting: wiring.trafficAccounting ?? null,
        coinCommerceStore: wiring.coinCommerceStore ?? null,
        dbPath: wiring.dbPath ?? null,
        schedulerEnabled: wiring.schedulerEnabled ?? {},
        rotationCreation: wiring.rotationCreation ?? null,
        ...options
      });
      const result = await procedure.executeFreeze({
        snapshotId: input.snapshotId,
        checkpointId: input.checkpointId,
        outstandingJobs: input.outstandingJobs,
        t0ChecklistLine: input.t0ChecklistLine
      });
      res.json(result);
    } catch (error) {
      sendD1FreezeError(res, error);
    }
  });

  return router;
}
