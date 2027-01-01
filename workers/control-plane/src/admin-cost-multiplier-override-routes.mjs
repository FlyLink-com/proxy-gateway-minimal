// Admin cost-multiplier operator override writes (2027-01-01,
// Yi approved; design operator-override-design.md, migration
// 0053). Backend API only; the Admin frontend consumes the
// read side through the cost-multiplier projection (override /
// override_history per node), so this module is writes only:
//
//   POST /api/admin/platform/metering/cost-multiplier/overrides
//        { nodeRef, reason, durationHours, targetStatus? }
//        create an override (target is always 'yellow'; a body
//        naming any other target is refused, never coerced)
//   POST /api/admin/platform/metering/cost-multiplier/overrides/:id/revoke
//        { reason? }  revoke an active override early
//
// Authorization mirrors the ops-alert ack exactly (the design's
// "门禁三件套"): ops.write OR node.write capability (backward
// compatibility, same as ack), fresh MFA (15 min), the business
// write gate (ADMIN_WRITE_PRODUCTION_ENABLED, default closed),
// and the write itself runs through the epoch-fenced D1 batch.
// Mounting enables nothing by itself; pre-0053 schema fails
// closed 503, never a fabricated success.

import {
  bareError, exactKeys, jsonResponse, nowIso, readJsonBody,
} from "./admin-backend-shared.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import {
  OVERRIDE_MAX_DURATION_HOURS, OVERRIDE_MIN_DURATION_HOURS,
  OVERRIDE_REASON_MAX_LENGTH, OVERRIDE_TARGET_STATUS,
  createOverride, isKnownMeteringNode, overrideProjection,
  revokeOverride,
} from "./cost-multiplier-override.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import {
  NODE_WRITE, hasNodeCapability, resolveNodeCapabilities,
} from "./node-capabilities.mjs";
import {
  OPS_WRITE, hasOpsCapability, resolveOpsCapabilities,
} from "./ops-capabilities.mjs";

export const COST_MULTIPLIER_OVERRIDES_PATH =
  "/api/admin/platform/metering/cost-multiplier/overrides";
const REVOKE_PATH = new RegExp(
  `^${COST_MULTIPLIER_OVERRIDES_PATH}/([^/]+)/revoke$`);
const MFA_MAX_AGE_MS = 15 * 60_000;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isFresh(actor, options) {
  const nowMs = Date.parse(nowIso(options));
  return Number.isSafeInteger(actor?.authTime)
    && actor.authTime * 1000 <= nowMs + 60_000
    && nowMs - actor.authTime * 1000 <= MFA_MAX_AGE_MS;
}

function validReason(value, { required }) {
  if (value === undefined || value === null) return !required;
  return typeof value === "string"
    && value.trim().length >= 1
    && value.trim().length <= OVERRIDE_REASON_MAX_LENGTH;
}

async function create(request, db, actorRef, now) {
  const body = await readJsonBody(request);
  if (!body || !exactKeys(body,
    ["nodeRef", "reason", "durationHours"], ["targetStatus"])) {
    return bareError(400, "invalid_body");
  }
  const { nodeRef, reason, durationHours, targetStatus } = body;
  if (typeof nodeRef !== "string" || !REF_PATTERN.test(nodeRef)
      || !validReason(reason, { required: true })
      || !Number.isInteger(durationHours)
      || durationHours < OVERRIDE_MIN_DURATION_HOURS
      || durationHours > OVERRIDE_MAX_DURATION_HOURS
      || (targetStatus !== undefined
        && targetStatus !== OVERRIDE_TARGET_STATUS)) {
    return bareError(400, "invalid_body");
  }
  if (!await isKnownMeteringNode(db, nodeRef)) {
    return bareError(400, "unknown_node");
  }
  const result = await createOverride(db, {
    nodeRef, reason: reason.trim(), durationHours,
    actor: actorRef, now,
  });
  if (result.error === "already_active") {
    return bareError(409, "override_already_active");
  }
  return jsonResponse(200, {
    override: overrideProjection(result.row, now),
  });
}

async function revoke(request, db, actorRef, now, overrideId) {
  // Body is optional ({ reason? }); an absent body is fine, a
  // malformed one is not.
  const raw = await request.text();
  let body = {};
  if (raw.trim()) {
    try { body = JSON.parse(raw); } catch {
      return bareError(400, "invalid_body");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)
        || !exactKeys(body, [], ["reason"])
        || !validReason(body.reason, { required: false })) {
      return bareError(400, "invalid_body");
    }
  }
  const result = await revokeOverride(db, {
    overrideId, actor: actorRef,
    reason: typeof body.reason === "string"
      ? body.reason.trim() : null,
    now,
  });
  if (result.error === "not_found") {
    return bareError(404, "override_not_found");
  }
  if (result.error === "not_active") {
    return bareError(409, "override_not_active");
  }
  return jsonResponse(200, {
    override: overrideProjection(result.row, now),
  });
}

// Returns a Response for the override write paths, or null when
// the path is not ours (dispatcher continues).
export async function handleAdminCostMultiplierOverrides(
  request, env, options, actor,
) {
  const url = new URL(request.url);
  const { pathname } = url;
  const revokeMatch = REVOKE_PATH.exec(pathname);
  if (pathname !== COST_MULTIPLIER_OVERRIDES_PATH && !revokeMatch) {
    return null;
  }
  if (request.method !== "POST") {
    return bareError(404, "not_found");
  }
  if ([...url.searchParams.keys()].length !== 0) {
    return bareError(400, "invalid_query");
  }
  try {
    let opsCapabilities;
    let nodeCapabilities;
    try {
      [opsCapabilities, nodeCapabilities] = await Promise.all([
        resolveOpsCapabilities(env.CONTROL_DB, actor.accountRef),
        resolveNodeCapabilities(env.CONTROL_DB, actor.accountRef),
      ]);
    } catch {
      return bareError(503, "ops_capability_source_unavailable");
    }
    if (!hasOpsCapability(opsCapabilities, OPS_WRITE)
        && !hasNodeCapability(nodeCapabilities, NODE_WRITE)) {
      return bareError(403, "ops_capability_forbidden");
    }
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
    const now = nowIso(options);
    const actorRef =
      `cognito-admin:${actor?.subject ?? actor?.accountRef ?? "unknown"}`;
    if (pathname === COST_MULTIPLIER_OVERRIDES_PATH) {
      return await create(request, db, actorRef, now);
    }
    let overrideId;
    try {
      overrideId = decodeURIComponent(revokeMatch[1]);
    } catch {
      return bareError(400, "invalid_query");
    }
    if (!REF_PATTERN.test(overrideId)) {
      return bareError(400, "invalid_query");
    }
    return await revoke(request, db, actorRef, now, overrideId);
  } catch {
    // Pre-0053 schema or source failure: fail closed, never a
    // fabricated success.
    return bareError(503, "source_unavailable");
  }
}
