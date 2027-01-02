// Metering reconciliation detail projection (2026-12-31, Yi
// approved the recommended design). Rides the ops-alerts/health
// response as `meteringReconciliation`, directly under the cost
// multiplier panel in the Admin alert center, because the relay
// cannot gain a new route file on the Vercel Hobby 12-function
// cap (#1227/#1230 precedent). Same ops.read|node.read gate as
// the health route itself, so the ride-along widens no access.
//
// Contract (snake-case day fields, like the cost multiplier):
//   { schemaVersion: "admin-metering-reconciliation/v1",
//     generatedAt, window_days,
//     nodes: [{ nodeRef, nodeLabel,
//               status: "collected" | "not_collected",
//               days: [{ beijing_day,
//                        user_traffic_gb, user_upload_gb,
//                        user_download_gb, user_sample_rows,
//                        nic_rx_gb, nic_tx_gb, nic_total_gb,
//                        user_to_nic_ratio,
//                        verdict: "ok" | "warn" | "bad",
//                        source_verdict:
//                          "ok" | "anomaly" | "insufficient_data",
//                        gap_event_count, updated_at,
//                        nic_protocol, protocol_client_leg_gb,
//                        protocol_sample_rows,
//                        nic_beyond_client_leg_gb }] }] }
//
// nic_protocol (0056) is the NIC-side per-protocol split the
// evaluator persisted from counter_kind='protocol' samples:
// { vless|hy2|tuic: { rx_gb, tx_gb, sample_rows } } with
// rx = client -> node, tx = node -> client. It is null when the
// day predates the split (or 0056 is not applied yet) -- never a
// fabricated zero map. protocol_client_leg_gb sums the split:
// the client-facing leg as the protocol cores saw it.
// nic_beyond_client_leg_gb = nic_total_gb - that sum: the
// target-facing leg plus encapsulation overhead, retransmits,
// node self-traffic and anything the cores never attributed.
// The two derived fields are null exactly when nic_protocol is.
//
// Ratio semantics, deliberately distinct from the multiplier
// observation above it: user_to_nic_ratio = user ledger bytes /
// NIC (rx+tx) bytes. Proxy traffic crosses the NIC twice, so a
// healthy ratio sits near 0.4-0.5. The multiplier's observed
// value is egress (NIC tx only) / user ledger (~1.2 anchor) --
// different numerator and denominator; the two numbers must
// never be compared directly. Verdict mapping: source "ok" ->
// ok, "insufficient_data" (NIC volume below the meaningful
// floor, ratio null) -> warn (never green), "anomaly" -> bad.
// gap_event_count counts platform_metering_gap_events for the
// node's channels on that Beijing day, excluding
// cursor_initialized (new-credential trace rows are not gaps);
// it is null (not a
// fabricated 0) when the gap table is absent (pre-0043).
// A node with no reconciliation rows (pre-0043 schema or no
// data yet) reports status "not_collected" with empty days --
// an honest neutral placeholder, never green. GB is decimal
// (bytes / 1e9), matching the cost-multiplier projection.
// Days are the latest RECONCILIATION_WINDOW_DAYS rows per node,
// newest first. This projection never throws: any source
// failure degrades to not_collected nodes so it can never blank
// the health lights it rides on.

import { nowIso } from "./admin-backend-shared.mjs";
import { NODE_TRAFFIC_NODE_CHANNELS }
  from "./commerce/node-traffic-metering-isolated.mjs";
import { nodeDisplayName } from "./ops-alerts.mjs";

export const RECONCILIATION_WINDOW_DAYS = 14;

const gb = (bytes) => Number(bytes ?? 0) / 1e9;

const VERDICT_MAP = Object.freeze({
  ok: "ok",
  insufficient_data: "warn",
  anomaly: "bad",
});

export function reconciliationDisplayVerdict(sourceVerdict) {
  // Unknown source verdicts degrade to warn, never ok.
  return VERDICT_MAP[sourceVerdict] ?? "warn";
}

function notCollectedNode(nodeRef) {
  const label = nodeDisplayName(nodeRef);
  return {
    nodeRef,
    nodeLabel: label === nodeRef ? null : label,
    status: "not_collected",
    days: [],
  };
}

async function gapCountsByDay(db, nodeRef, days) {
  const channels = NODE_TRAFFIC_NODE_CHANNELS[nodeRef];
  if (!channels?.length || days.length === 0) return null;
  try {
    const channelMarks = channels.map(() => "?").join(",");
    const dayMarks = days.map(() => "?").join(",");
    const { results } = await db.prepare(
      `SELECT date(created_at, '+8 hours') AS beijing_day,
              COUNT(*) AS n
         FROM platform_metering_gap_events
        WHERE channel_ref IN (${channelMarks})
          AND event_kind <> 'cursor_initialized'
          AND date(created_at, '+8 hours') IN (${dayMarks})
        GROUP BY beijing_day`,
    ).bind(...channels, ...days).all();
    const counts = new Map(days.map((day) => [day, 0]));
    for (const row of results ?? []) {
      if (counts.has(row.beijing_day)) {
        counts.set(row.beijing_day, Number(row.n ?? 0));
      }
    }
    return counts;
  } catch {
    // Gap table absent (pre-0043): unknown, not zero.
    return null;
  }
}

function parseNicProtocol(raw) {
  if (typeof raw !== "string" || raw === "" || raw === "{}") {
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const out = {};
  let clientLegBytes = 0;
  let sampleRows = 0;
  for (const [protocol, entry] of Object.entries(parsed)) {
    const rx = Number(entry?.rx_bytes ?? 0);
    const tx = Number(entry?.tx_bytes ?? 0);
    const rows = Number(entry?.sample_rows ?? 0);
    out[protocol] = {
      rx_gb: gb(rx), tx_gb: gb(tx), sample_rows: rows,
    };
    clientLegBytes += rx + tx;
    sampleRows += rows;
  }
  if (Object.keys(out).length === 0) return null;
  return { byProtocol: out, clientLegBytes, sampleRows };
}

async function reconciliationNode(db, nodeRef) {
  let rows;
  try {
    const { results } = await db.prepare(
      `SELECT beijing_day, user_upload_bytes, user_download_bytes,
              user_sample_rows, nic_rx_bytes, nic_tx_bytes,
              nic_protocol_json,
              user_to_nic_ratio, verdict, updated_at
         FROM platform_metering_daily_reconciliation
        WHERE node_ref = ?
        ORDER BY beijing_day DESC LIMIT ?`,
    ).bind(nodeRef, RECONCILIATION_WINDOW_DAYS).all();
    rows = results ?? [];
  } catch {
    // Pre-0056 schema: the split column does not exist yet; fall
    // back to the pre-0056 field set (nic_protocol stays null)
    // instead of degrading the whole node to not_collected.
    try {
      const { results } = await db.prepare(
        `SELECT beijing_day, user_upload_bytes, user_download_bytes,
                user_sample_rows, nic_rx_bytes, nic_tx_bytes,
                user_to_nic_ratio, verdict, updated_at
           FROM platform_metering_daily_reconciliation
          WHERE node_ref = ?
          ORDER BY beijing_day DESC LIMIT ?`,
      ).bind(nodeRef, RECONCILIATION_WINDOW_DAYS).all();
      rows = results ?? [];
    } catch {
      return notCollectedNode(nodeRef);
    }
  }
  if (rows.length === 0) return notCollectedNode(nodeRef);
  const gapCounts = await gapCountsByDay(
    db, nodeRef, rows.map((row) => row.beijing_day));
  const label = nodeDisplayName(nodeRef);
  return {
    nodeRef,
    nodeLabel: label === nodeRef ? null : label,
    status: "collected",
    days: rows.map((row) => {
      const nicTotalBytes = Number(row.nic_rx_bytes ?? 0)
        + Number(row.nic_tx_bytes ?? 0);
      const split = parseNicProtocol(row.nic_protocol_json);
      return {
        beijing_day: row.beijing_day,
        user_traffic_gb: gb(Number(row.user_upload_bytes ?? 0)
          + Number(row.user_download_bytes ?? 0)),
        user_upload_gb: gb(row.user_upload_bytes),
        user_download_gb: gb(row.user_download_bytes),
        user_sample_rows: Number(row.user_sample_rows ?? 0),
        nic_rx_gb: gb(row.nic_rx_bytes),
        nic_tx_gb: gb(row.nic_tx_bytes),
        nic_total_gb: gb(nicTotalBytes),
        nic_protocol: split ? split.byProtocol : null,
        protocol_client_leg_gb: split
          ? gb(split.clientLegBytes) : null,
        protocol_sample_rows: split ? split.sampleRows : null,
        nic_beyond_client_leg_gb: split
          ? gb(nicTotalBytes - split.clientLegBytes) : null,
        user_to_nic_ratio: row.user_to_nic_ratio ?? null,
        verdict: reconciliationDisplayVerdict(row.verdict),
        source_verdict: row.verdict ?? null,
        gap_event_count: gapCounts
          ? (gapCounts.get(row.beijing_day) ?? 0) : null,
        updated_at: row.updated_at ?? null,
      };
    }),
  };
}

// Never throws (see header): a broken source degrades every
// known node to not_collected.
export async function meteringReconciliationProjection(db, generatedAt) {
  const at = typeof generatedAt === "string" && generatedAt
    ? generatedAt : nowIso();
  try {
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
      nodes.push(await reconciliationNode(db, nodeRef));
    }
    return {
      schemaVersion: "admin-metering-reconciliation/v1",
      generatedAt: at,
      window_days: RECONCILIATION_WINDOW_DAYS,
      nodes,
    };
  } catch {
    return {
      schemaVersion: "admin-metering-reconciliation/v1",
      generatedAt: at,
      window_days: RECONCILIATION_WINDOW_DAYS,
      nodes: Object.keys(NODE_TRAFFIC_NODE_CHANNELS)
        .map((nodeRef) => notCollectedNode(nodeRef)),
    };
  }
}
