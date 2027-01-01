// GET /api/admin/platform/node-traffic (data layer only, phase 1).
//
// Per-node provider-quota usage / NIC totals / collector heartbeat
// freshness / firing ops alerts, schema admin-node-traffic/v1.
// Byte sums are TEXT (64-bit safe). The usage-ledger v1 contract
// is untouched. Auth: shared Admin session in the dispatcher,
// then the node.read/ops.read gate in admin-node-routes.mjs
// (plain admins without a grant get 403); missing node-traffic
// tables fail closed 503, never empty data. Relay entry:
// GET /api/read/v1/admin/platform/node-traffic (read-only).

import { fail, jsonResponse } from "./admin-backend-shared.mjs";
import { nodeTrafficAdminProjection }
  from "./commerce/node-traffic-metering-isolated.mjs";

export async function nodeTrafficSummary(db, url, options) {
  if ([...url.searchParams.keys()].length !== 0) {
    fail(400, "invalid_query");
  }
  const now = options?.now ? new Date(options.now) : new Date();
  if (!Number.isFinite(now.getTime())) fail(503, "source_unavailable");
  const projection = await nodeTrafficAdminProjection(db, {
    now, env: options?.env ?? {},
  });
  // Dynamic cost multiplier (internal cost accounting only,
  // never user deduction): latest reconciled day per node.
  // Pre-0045 columns absent -> not_collected, never fabricated.
  for (const node of projection.nodes ?? []) {
    node.costMultiplier = { state: "not_collected" };
    try {
      const row = await db.prepare(
        `SELECT beijing_day, cost_multiplier_observed,
                cost_multiplier_target, cost_multiplier_control,
                cumulative_gap_bytes, gap_delta_bytes,
                multiplier_status, user_upload_bytes,
                user_download_bytes, nic_tx_bytes
           FROM platform_metering_daily_reconciliation
          WHERE node_ref = ?
            AND cost_multiplier_control IS NOT NULL
          ORDER BY beijing_day DESC LIMIT 1`,
      ).bind(node.nodeRef).first();
      if (row) {
        node.costMultiplier = {
          state: "measured",
          internalOnly: true,
          beijingDay: row.beijing_day,
          costMultiplierObserved: row.cost_multiplier_observed,
          costMultiplierTarget: row.cost_multiplier_target,
          costMultiplierControl: row.cost_multiplier_control,
          cumulativeGapBytes: String(row.cumulative_gap_bytes ?? 0),
          gapDeltaBytes: String(row.gap_delta_bytes ?? 0),
          multiplierStatus: row.multiplier_status,
          userBytes: String(Number(row.user_upload_bytes ?? 0)
            + Number(row.user_download_bytes ?? 0)),
          exitBytes: String(row.nic_tx_bytes ?? 0),
        };
      }
    } catch { /* pre-0045: stay not_collected */ }
  }
  return jsonResponse(200, projection);
}
