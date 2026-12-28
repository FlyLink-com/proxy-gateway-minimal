// GET /api/admin/platform/node-traffic (data layer only, phase 1).
//
// Per-node provider-quota usage / NIC totals / collector heartbeat
// freshness / firing ops alerts, schema admin-node-traffic/v1.
// Byte sums are TEXT (64-bit safe). This is the backend data layer
// for a future Admin node-management card; no Admin frontend is
// changed here, and the usage-ledger v1 contract is untouched.
// Auth is the shared Admin session (requireAdmin in the dispatcher
// before READ_ROUTES); missing node-traffic tables fail closed 503
// via the dispatcher's AdminRouteError handling, never empty data.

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
  return jsonResponse(200, projection);
}
