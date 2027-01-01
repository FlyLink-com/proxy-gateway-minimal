// Admin child-node skeleton surface (phase 1, 2026-12-28).
//
//   GET  /api/admin/platform/nodes                     list + health
//   GET  /api/admin/platform/nodes/render-equivalence  D1-vs-secret
//        render equivalence (the NODE_RENDER_FROM_D1_ENABLED flip
//        gate; channel refs + digests only, no server configs)
//   POST /api/admin/platform/nodes                     register
//   GET  /api/admin/platform/nodes/:nodeRef            detail
//   POST /api/admin/platform/nodes/:nodeRef/adopt      adopt legacy
//   POST /api/admin/platform/nodes/:nodeRef/enable
//   POST /api/admin/platform/nodes/:nodeRef/disable
//   POST /api/admin/platform/nodes/:nodeRef/retire
//   POST /api/admin/platform/nodes/:nodeRef/install-token
//   POST /api/admin/platform/nodes/:nodeRef/token/rotate
//   POST /api/admin/platform/nodes/:nodeRef/token/:tokenId/revoke
//   POST /api/admin/platform/nodes/:nodeRef/protector/rotate
//   POST /api/admin/platform/nodes/:nodeRef/backfill
//   POST /api/admin/platform/nodes/:nodeRef/backfill/run
//   PUT  /api/admin/platform/node-version-targets/:component
//   GET  /api/admin/platform/node-traffic  per-node quota/NIC/
//        collector-heartbeat projection (admin-node-traffic/v1)
//
// Authorization, three layers, all fail closed:
// - Admin session (dispatcher: authenticateAdmin) for everything;
// - node.read / node.write capability (node-capabilities.mjs) --
//   plain admins without a grant get nothing, not even the list.
//   Reads additionally accept ops.read (ops-capabilities.mjs):
//   the operator's ops_role=super_admin (seeded for the alert
//   center) reads the node page without seeding
//   node_role=super_admin, which would also grant node.write
//   (registration / install-token / per-node key issuance).
//   ops.read never satisfies a write; writes stay node.write
//   only. This mirrors the ops-alert/cost-multiplier cross-read
//   precedent (ops.read OR node.read) in the other direction;
// - writes additionally require fresh MFA (auth_time within 15 min,
//   same window as money writes) and the business write gate
//   (ADMIN_WRITE_PRODUCTION_ENABLED in production, default closed),
//   and run through the epoch-fenced D1 batch.
// One-time secrets (install token, rotated API token, protector
// key) appear only in the issuing response, never in lists/detail.

import {
  AdminRouteError, bareError, jsonResponse, nowIso, readJsonBody,
} from "./admin-backend-shared.mjs";
import { nodeTrafficSummary } from "./admin-node-traffic-routes.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import {
  NODE_READ, NODE_WRITE, hasNodeCapability, resolveNodeCapabilities,
} from "./node-capabilities.mjs";
import {
  NodeSkeletonError, adoptNode, createBackfillJob, listNodesHealth,
  nodeDetail, registerNode, reissueInstallToken, renderEquivalence,
  revokeApiToken,
  rotateApiToken, rotateProtectorKey, runBackfillChunk,
  setVersionTarget, transitionNodeState,
} from "./node-skeleton.mjs";
import {
  RatePolicyError, getRatePolicy, putRatePolicy,
} from "./node-rate-policy.mjs";
import {
  OPS_READ, hasOpsCapability, resolveOpsCapabilities,
} from "./ops-capabilities.mjs";

const ROOT = "/api/admin/platform/nodes";
const TRAFFIC_ROOT = "/api/admin/platform/node-traffic";
const TARGETS_ROOT = "/api/admin/platform/node-version-targets";
const MFA_MAX_AGE_MS = 15 * 60_000;

function isFresh(actor, options) {
  const nowMs = Date.parse(nowIso(options));
  return Number.isSafeInteger(actor?.authTime)
    && actor.authTime * 1000 <= nowMs + 60_000
    && nowMs - actor.authTime * 1000 <= MFA_MAX_AGE_MS;
}

function actorRef(actor) {
  return `cognito-admin:${actor?.subject ?? actor?.accountRef ?? "unknown"}`;
}

// Returns a Response for node-skeleton Admin paths, or null when the
// path is not ours (dispatcher continues to other Admin routes).
export async function handleAdminNodes(request, env, options, actor) {
  const url = new URL(request.url);
  const { pathname } = url;
  const isOurs = pathname === ROOT || pathname.startsWith(`${ROOT}/`)
    || pathname === TRAFFIC_ROOT
    || pathname.startsWith(`${TARGETS_ROOT}/`);
  if (!isOurs) return null;
  try {
    let capabilities;
    try {
      capabilities = await resolveNodeCapabilities(
        env.CONTROL_DB, actor.accountRef);
    } catch {
      return bareError(503, "node_capability_source_unavailable");
    }
    const write = request.method !== "GET";
    if (write) {
      // ops.read/ops.write never satisfy a node write.
      if (!hasNodeCapability(capabilities, NODE_WRITE)) {
        return bareError(403, "node_capability_forbidden");
      }
    } else if (!hasNodeCapability(capabilities, NODE_READ)) {
      let opsCapabilities;
      try {
        opsCapabilities = await resolveOpsCapabilities(
          env.CONTROL_DB, actor.accountRef);
      } catch {
        return bareError(503, "node_capability_source_unavailable");
      }
      if (!hasOpsCapability(opsCapabilities, OPS_READ)) {
        return bareError(403, "node_capability_forbidden");
      }
    }
    if ([...url.searchParams.keys()].length !== 0) {
      return bareError(400, "invalid_query");
    }
    const now = nowIso(options);
    if (!write) {
      if (pathname === TRAFFIC_ROOT) {
        return await nodeTrafficSummary(env.CONTROL_DB, url, {
          ...options, env, now,
        });
      }
      if (pathname === ROOT) {
        return jsonResponse(200, await listNodesHealth({
          db: env.CONTROL_DB, env, now,
        }));
      }
      if (pathname === `${ROOT}/render-equivalence`) {
        return jsonResponse(200, await renderEquivalence({
          db: env.CONTROL_DB, env, now,
        }));
      }
      const rateMatch = new RegExp(
        `^${ROOT}/([^/]+)/rate-policy$`).exec(pathname);
      if (rateMatch) {
        return jsonResponse(200, await getRatePolicy({
          db: env.CONTROL_DB, env,
          nodeRef: decodeURIComponent(rateMatch[1]), now,
        }));
      }
      const detailMatch = new RegExp(`^${ROOT}/([^/]+)$`).exec(pathname);
      if (detailMatch) {
        return jsonResponse(200, await nodeDetail({
          db: env.CONTROL_DB, env,
          nodeRef: decodeURIComponent(detailMatch[1]), now,
        }));
      }
      return bareError(404, "not_found");
    }
    // Writes: fresh MFA + write gate, then fenced batch.
    if (!isFresh(actor, options)) {
      return bareError(403, "admin_fresh_mfa_required");
    }
    let gate;
    try {
      gate = await resolveMoneyWriteGate(env, {
        allowProduction: true,
        productionFlag: "ADMIN_WRITE_PRODUCTION_ENABLED",
      });
    } catch (error) {
      return bareError(503, error?.code ?? "business_write_not_enabled");
    }
    const db = createEpochFencedD1Global(env.CONTROL_DB, gate.epoch);
    const body = await readJsonBody(request, 65536);
    if (body === null && request.method !== "POST") {
      return bareError(400, "invalid_body");
    }
    const actorId = actorRef(actor);
    const targetMatch = new RegExp(`^${TARGETS_ROOT}/([^/]+)$`).exec(pathname);
    if (targetMatch && request.method === "PUT") {
      return jsonResponse(200, await setVersionTarget({
        db, actorRef: actorId,
        component: decodeURIComponent(targetMatch[1]),
        latestVersion: body?.latestVersion, now,
      }));
    }
    if (pathname === ROOT && request.method === "POST") {
      if (body === null) return bareError(400, "invalid_body");
      return jsonResponse(201, await registerNode({
        db, env, actorRef: actorId, body, now,
      }));
    }
    const ratePutMatch = new RegExp(
      `^${ROOT}/([^/]+)/rate-policy$`).exec(pathname);
    if (ratePutMatch && request.method === "PUT") {
      if (body === null) return bareError(400, "invalid_body");
      return jsonResponse(200, await putRatePolicy({
        db, env, actorRef: actorId,
        nodeRef: decodeURIComponent(ratePutMatch[1]), body, now,
      }));
    }
    const actionMatch = new RegExp(
      `^${ROOT}/([^/]+)/(adopt|enable|disable|retire|install-token`
      + `|token/rotate|protector/rotate|backfill|backfill/run)$`,
    ).exec(pathname);
    const revokeMatch = new RegExp(
      `^${ROOT}/([^/]+)/token/([^/]+)/revoke$`).exec(pathname);
    if (revokeMatch && request.method === "POST") {
      return jsonResponse(200, await revokeApiToken({
        db, actorRef: actorId,
        nodeRef: decodeURIComponent(revokeMatch[1]),
        tokenId: decodeURIComponent(revokeMatch[2]), now,
      }));
    }
    if (!actionMatch || request.method !== "POST") {
      return bareError(404, "not_found");
    }
    const nodeRef = decodeURIComponent(actionMatch[1]);
    const action = actionMatch[2];
    switch (action) {
      case "adopt":
        if (body === null) return bareError(400, "invalid_body");
        return jsonResponse(201, await adoptNode({
          db, env, actorRef: actorId, nodeRef, body, now,
        }));
      case "enable":
      case "disable":
      case "retire":
        return jsonResponse(200, await transitionNodeState({
          db, actorRef: actorId, nodeRef, action, now,
        }));
      case "install-token":
        return jsonResponse(201, await reissueInstallToken({
          db, actorRef: actorId, nodeRef, now,
        }));
      case "token/rotate":
        return jsonResponse(201, await rotateApiToken({
          db, actorRef: actorId, nodeRef, body: body ?? {}, now,
        }));
      case "protector/rotate":
        return jsonResponse(201, await rotateProtectorKey({
          db, env, actorRef: actorId, nodeRef, now,
        }));
      case "backfill":
        return jsonResponse(201, await createBackfillJob({
          db, actorRef: actorId, nodeRef, now,
        }));
      case "backfill/run":
        return jsonResponse(200, await runBackfillChunk({
          db, env, nodeRef,
          jobId: body?.jobId ?? null, limit: body?.limit, now,
        }));
      default:
        return bareError(404, "not_found");
    }
  } catch (error) {
    if (error instanceof AdminRouteError) {
      return bareError(error.status, error.code);
    }
    if (error instanceof RatePolicyError) {
      return bareError(error.status, error.code);
    }
    if (error instanceof NodeSkeletonError) {
      return bareError(error.status, error.code);
    }
    return bareError(503, "source_unavailable");
  }
}
