// GET /api/admin/platform/metering/slope-billing
// (斜率入账影子账对比, 2026-12-31).
//
// Shadow-vs-actual comparison for gray rollout: per Beijing day
// and ledger kind, raw bytes (actual deduction basis) vs billed
// bytes and the difference (extra_gb / extra_ratio), plus mode
// and allowlist size so Admin shows whether enforce is even on.
// not_collected pre-0046; empty when the ledger exists but no
// sample has been recorded yet. Authorization mirrors the
// cost-multiplier read exactly: Admin session in the dispatcher,
// then ops.read OR node.read, else 403.
//
// Relay bypass (cost-multiplier precedent #1230): the relay
// cannot gain route files on the Vercel Hobby 12-function cap,
// so this projection also rides the ops-alerts/health response
// as `slopeBilling` (already relay-reachable, same gate, no
// access widening). The standalone route stays for direct
// Worker consumers.

import { bareError, jsonResponse, nowIso }
  from "./admin-backend-shared.mjs";
import {
  NODE_READ, hasNodeCapability, resolveNodeCapabilities,
} from "./node-capabilities.mjs";
import {
  OPS_READ, hasOpsCapability, resolveOpsCapabilities,
} from "./ops-capabilities.mjs";
import {
  resolveSlopeBillingConfig, slopeBillingReport,
} from "./slope-billing.mjs";

export const SLOPE_BILLING_PATH =
  "/api/admin/platform/metering/slope-billing";

// Never throws: slopeBillingReport already degrades to
// not_collected on any source failure.
export async function slopeBillingProjection(db, env, generatedAt) {
  return slopeBillingReport(db, {
    days: 7,
    config: resolveSlopeBillingConfig(env),
    generatedAt,
  });
}

export async function handleAdminSlopeBilling(
  request, env, options, actor,
) {
  const url = new URL(request.url);
  if (url.pathname !== SLOPE_BILLING_PATH) return null;
  if (request.method !== "GET") {
    return bareError(405, "method_not_allowed");
  }
  if ([...url.searchParams.keys()].length !== 0) {
    return bareError(400, "invalid_query");
  }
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
  if (!hasOpsCapability(opsCapabilities, OPS_READ)
      && !hasNodeCapability(nodeCapabilities, NODE_READ)) {
    return bareError(403, "ops_capability_forbidden");
  }
  return jsonResponse(200, await slopeBillingProjection(
    env.CONTROL_DB, env, nowIso(options)));
}
