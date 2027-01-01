// GET /api/admin/platform/metering/cost-multiplier
// (dynamic cost multiplier, internal cost accounting only --
// never user quota deduction; Yi ruling 2026-12-31).
//
// Snake-case contract adopted from the Admin frontend (#71):
//   { schemaVersion, generatedAt, nodes: [{
//       nodeRef, nodeLabel,
//       cost_multiplier_observed, cost_multiplier_target,
//       cost_multiplier_control, cumulative_gap_gb,
//       multiplier_status, user_traffic_gb, egress_traffic_gb,
//       window_days, updated_at,
//       days: [{ beijing_day, observed, target, control,
//                status }] }] }
// days is the per-day multiplier series for the Admin curve:
// the latest 14 reconciled multiplier days, oldest first
// (chart order), observed/target/control mirroring the node's
// cost_multiplier_* fields for that day. A not_collected node
// carries days: [] -- no fabricated series.
// Each node also carries `override` (the active operator
// override, 0053; null when none) and `override_history` (the
// node's latest 5 override events) so the Admin multiplier page
// can show "人工覆盖中" with operator/reason/expiry instead of a
// bare yellow. Pre-0053 both degrade to null / [].
// multiplier_status is green|yellow|red|frozen|
// insufficient_sample (first/half-covered day, judgement
// frozen, neutral) for a measured
// node and "not_collected" when there is no reconciled
// multiplier row yet (pre-0045 schema, or no data): observed /
// control / traffic are then null, the target still reports the
// constant anchor and cumulative_gap_gb is 0, so the frontend
// renders an honest placeholder instead of fabricated numbers
// (its parser maps the unknown status to "unknown", never
// green). GB is decimal (bytes / 1e9), matching the frontend
// example (60.1 GB user / 71.89 GB exit). user/egress traffic
// are the latest reconciled day's totals, so their ratio is the
// reported observed multiplier; window_days counts reconciled
// multiplier days inside the trailing 7-day window.
//
// Authorization mirrors the ops-alert reads (the frontend
// assumption was node.read, same gate as the alert center):
// Admin session in the dispatcher, then ops.read OR node.read
// (backward compatibility, exactly like admin-ops-alert-routes);
// a plain admin without a grant gets 403, never the data.
//
// Relay bypass (2026-12-31, subscription-aggregate precedent
// #1227): the relay cannot gain new route files on the Vercel
// Hobby 12-function cap, so its cost-multiplier read 404s in
// production while this Worker route is live. The projection
// below is therefore also attached to the ops-alerts/health
// response (already relay-reachable, same ops.read/node.read
// gate, so no access widening) as `costMultiplier`, with the
// identical contract. This standalone route stays for direct
// Worker consumers and for when the relay cap is lifted.

import { bareError, jsonResponse, nowIso }
  from "./admin-backend-shared.mjs";
import { COST_MULTIPLIER_TARGET } from "./cost-multiplier.mjs";
import {
  OVERRIDE_HISTORY_LIMIT, findActiveOverride, listOverrideEvents,
  overrideProjection,
} from "./cost-multiplier-override.mjs";
import { NODE_TRAFFIC_NODE_CHANNELS }
  from "./commerce/node-traffic-metering-isolated.mjs";
import {
  NODE_READ, hasNodeCapability, resolveNodeCapabilities,
} from "./node-capabilities.mjs";
import {
  OPS_READ, hasOpsCapability, resolveOpsCapabilities,
} from "./ops-capabilities.mjs";
import { nodeDisplayName } from "./ops-alerts.mjs";

export const COST_MULTIPLIER_PATH =
  "/api/admin/platform/metering/cost-multiplier";

const MEASURED_STATUSES = new Set([
  "green", "yellow", "red", "frozen", "insufficient_sample",
]);
export const COST_MULTIPLIER_SERIES_DAYS = 14;
const gb = (bytes) => Number(bytes ?? 0) / 1e9;

function notCollectedNode(nodeRef) {
  const label = nodeDisplayName(nodeRef);
  return {
    nodeRef,
    nodeLabel: label === nodeRef ? null : label,
    cost_multiplier_observed: null,
    cost_multiplier_target: COST_MULTIPLIER_TARGET,
    cost_multiplier_control: null,
    cumulative_gap_gb: 0,
    multiplier_status: "not_collected",
    user_traffic_gb: null,
    egress_traffic_gb: null,
    window_days: null,
    updated_at: null,
    days: [],
    override: null,
    override_history: [],
  };
}

// Operator override fields (0053): the node's active override
// (full snake-case projection) plus its latest override events.
// Isolated failure, same contract as the days series: pre-0053
// schema or a broken override query degrades to null / [] and
// never blanks the measured node values above it.
async function costMultiplierOverrideFields(db, nodeRef, atIso) {
  try {
    const active = await findActiveOverride(db, nodeRef, atIso);
    return {
      override: active ? overrideProjection(active, atIso) : null,
      override_history: await listOverrideEvents(
        db, nodeRef, OVERRIDE_HISTORY_LIMIT),
    };
  } catch { return { override: null, override_history: [] }; }
}

// Latest multiplier days, oldest first for the curve. Isolated
// failure: a broken series query degrades to days: [] and never
// blanks the measured node values above it.
async function costMultiplierDays(db, nodeRef) {
  try {
    const { results } = await db.prepare(
      `SELECT beijing_day, cost_multiplier_observed,
              cost_multiplier_target, cost_multiplier_control,
              multiplier_status
         FROM platform_metering_daily_reconciliation
        WHERE node_ref = ?
          AND cost_multiplier_control IS NOT NULL
        ORDER BY beijing_day DESC LIMIT ?`,
    ).bind(nodeRef, COST_MULTIPLIER_SERIES_DAYS).all();
    return (results ?? []).reverse().map((row) => ({
      beijing_day: row.beijing_day,
      observed: row.cost_multiplier_observed ?? null,
      target: row.cost_multiplier_target ?? COST_MULTIPLIER_TARGET,
      control: row.cost_multiplier_control ?? null,
      status: row.multiplier_status ?? null,
    }));
  } catch { return []; }
}

async function costMultiplierNode(db, nodeRef, atIso) {
  const overrideFields = await costMultiplierOverrideFields(
    db, nodeRef, atIso);
  let row = null;
  let windowDays = null;
  try {
    row = await db.prepare(
      `SELECT beijing_day, cost_multiplier_observed,
              cost_multiplier_target, cost_multiplier_control,
              cumulative_gap_bytes, multiplier_status,
              user_upload_bytes, user_download_bytes,
              nic_tx_bytes, updated_at
         FROM platform_metering_daily_reconciliation
        WHERE node_ref = ?
          AND cost_multiplier_control IS NOT NULL
        ORDER BY beijing_day DESC LIMIT 1`,
    ).bind(nodeRef).first();
    if (row) {
      const counted = await db.prepare(
        `SELECT COUNT(*) AS n
           FROM platform_metering_daily_reconciliation
          WHERE node_ref = ?
            AND cost_multiplier_control IS NOT NULL
            AND beijing_day > date(?, '-7 days')
            AND beijing_day <= ?`,
      ).bind(nodeRef, row.beijing_day, row.beijing_day).first();
      windowDays = Number(counted?.n ?? 0) || null;
    }
  } catch {
    // Pre-0045 columns / pre-0043 table: not_collected, never a
    // fabricated measurement and never a 503 that would blank
    // the whole panel during the deploy-order window.
    return { ...notCollectedNode(nodeRef), ...overrideFields };
  }
  if (!row || !MEASURED_STATUSES.has(row.multiplier_status)) {
    return { ...notCollectedNode(nodeRef), ...overrideFields };
  }
  const label = nodeDisplayName(nodeRef);
  return {
    nodeRef,
    nodeLabel: label === nodeRef ? null : label,
    cost_multiplier_observed: row.cost_multiplier_observed ?? null,
    cost_multiplier_target:
      row.cost_multiplier_target ?? COST_MULTIPLIER_TARGET,
    cost_multiplier_control: row.cost_multiplier_control ?? null,
    cumulative_gap_gb: gb(row.cumulative_gap_bytes),
    multiplier_status: row.multiplier_status,
    user_traffic_gb: gb(Number(row.user_upload_bytes ?? 0)
      + Number(row.user_download_bytes ?? 0)),
    egress_traffic_gb: gb(row.nic_tx_bytes),
    window_days: windowDays,
    updated_at: row.updated_at ?? null,
    days: await costMultiplierDays(db, nodeRef),
    ...overrideFields,
  };
}

// The reusable projection behind both the standalone route and
// the ops-alerts/health ride-along. Never throws: any source
// failure (pre-0043/0045 schema, a broken db handle, ...) degrades
// every known node to the honest not_collected placeholder, so a
// multiplier fault can never blank the health lights it rides on
// nor fabricate a measurement.
export async function costMultiplierProjection(db, generatedAt) {
  const at = typeof generatedAt === "string" && generatedAt
    ? generatedAt : nowIso();
  try {
    // Known metering nodes first (stable order), then any node the
    // reconciliation table knows about that the static map does
    // not, so a future node appears without a code change. A
    // missing table (pre-0043) simply contributes nothing.
    const nodeRefs = [...Object.keys(NODE_TRAFFIC_NODE_CHANNELS)];
    try {
      const { results } = await db.prepare(
        `SELECT DISTINCT node_ref
           FROM platform_metering_daily_reconciliation
          ORDER BY node_ref`,
      ).all();
      for (const row of results ?? []) {
        if (row.node_ref && !nodeRefs.includes(row.node_ref)) {
          nodeRefs.push(row.node_ref);
        }
      }
    } catch { /* pre-0043: static node list only */ }
    const nodes = [];
    for (const nodeRef of nodeRefs) {
      nodes.push(await costMultiplierNode(db, nodeRef, at));
    }
    return {
      schemaVersion: "admin-cost-multiplier/v1",
      generatedAt: at,
      nodes,
    };
  } catch {
    return {
      schemaVersion: "admin-cost-multiplier/v1",
      generatedAt: at,
      nodes: Object.keys(NODE_TRAFFIC_NODE_CHANNELS)
        .map((nodeRef) => notCollectedNode(nodeRef)),
    };
  }
}

// Returns a Response for the cost-multiplier Admin path, or null
// when the path is not ours (dispatcher continues).
export async function handleAdminCostMultiplier(
  request, env, options, actor,
) {
  const url = new URL(request.url);
  if (url.pathname !== COST_MULTIPLIER_PATH) return null;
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
  return jsonResponse(200, await costMultiplierProjection(
    env.CONTROL_DB, nowIso(options)));
}
