// D1 Stage 2 — loopback-only freeze execution entry point (C1 cutover).
//
// POST /api/admin/platform/d1-freeze-local executes the same R10 §5
// freeze procedure in-process (A0→A3→B) as
// /api/admin/platform/d1-freeze, via the same startup-held freeze
// coordinator and the same executor. GET
// /api/admin/platform/d1-freeze-local/status reports the held wiring
// the same way, so the operator can verify P2 before freezing.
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
// checklist line. A different snapshot id creates a fresh coordinator
// from the same held wiring — the held coordinator itself is never
// mutated.

import { Router } from "express";
import {
  DEFAULT_ADMIN_ALLOWED_CIDRS,
  createIpAllowlist,
  normalizeIpAddress
} from "../services/ip-address.mjs";
import { createFreezeDrainCoordinator } from "../services/platform/d1-card9-freeze-drain-coordinator.mjs";
import {
  createD1FreezeExecutor,
  D1_FREEZE_EXECUTION_SCHEMA_VERSION,
  deriveFreezeCheckpointId
} from "../services/platform/d1-freeze-executor.mjs";
import {
  sendD1FreezeError,
  validateD1FreezeBody
} from "./admin-d1-freeze.mjs";

const PATH = "/api/admin/platform/d1-freeze-local";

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

export function adminD1FreezeLocalRoutes(state) {
  const router = Router();
  if (state?.platform?.adminAuthorizationEnabled !== true) return router;

  router.use(PATH, (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get(`${PATH}/status`, requireLoopback, (_req, res) => {
    res.set("Cache-Control", "no-store");
    const coordinator = state.platform?.d1FreezeCoordinator;
    const wiring = state.platform?.d1FreezeWiring;
    if (!coordinator || !wiring) {
      res.status(503).json({
        schemaVersion: D1_FREEZE_EXECUTION_SCHEMA_VERSION,
        wiringInstalled: false,
        error: "d1_freeze_unavailable",
        message: "freeze wiring is not installed in this process"
      });
      return;
    }
    let authority = null;
    let authorityError = null;
    try {
      authority = coordinator.currentAuthority();
    } catch (error) {
      authorityError = error?.code || "authority_unreadable";
    }
    res.json({
      schemaVersion: D1_FREEZE_EXECUTION_SCHEMA_VERSION,
      wiringInstalled: true,
      snapshotId: coordinator.snapshotId,
      schedulerWiring: coordinator.schedulerWiring(),
      authority,
      authorityError,
      checkpointIdDefault: deriveFreezeCheckpointId(coordinator.snapshotId)
    });
  });

  router.post(PATH, requireLoopback, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const coordinator = state.platform?.d1FreezeCoordinator;
    const wiring = state.platform?.d1FreezeWiring;
    if (!coordinator || !wiring) {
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
    try {
      let effectiveCoordinator = coordinator;
      if (input.snapshotId && input.snapshotId !== coordinator.snapshotId) {
        effectiveCoordinator = createFreezeDrainCoordinator(wiring.db, {
          snapshotId: input.snapshotId,
          scheduler: wiring.scheduler
        });
      }
      const executor = createD1FreezeExecutor({
        db: wiring.db,
        coordinator: effectiveCoordinator,
        deferredSnapshot: wiring.deferredSnapshot ?? null,
        trafficAccounting: wiring.trafficAccounting ?? null,
        coinCommerceStore: wiring.coinCommerceStore ?? null,
        dbPath: wiring.dbPath ?? null,
        schedulerEnabled: wiring.schedulerEnabled ?? {},
        rotationCreation: wiring.rotationCreation ?? null,
        ...(state.platform.d1FreezeExecutorOptions ?? {})
      });
      const result = await executor.executeFreeze({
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
