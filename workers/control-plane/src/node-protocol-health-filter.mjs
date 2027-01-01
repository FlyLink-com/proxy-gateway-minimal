// Batch 0 light linkage (2027-01-01, Yi-approved caliber in
// docs/dashboard-gap-remediation batch0 plan): when a JP node
// protocol collector's heartbeat goes stale, subscription rendering
// stops handing that protocol to users until the heartbeat recovers.
//
// Design, fixed by the approved caliber -- do not drift:
//   * Protocol granularity only. vless / hy2 / tuic are removed
//     independently; there is NO whole-node removal tier.
//   * Threshold 15 minutes, the same caliber as collector_stall
//     (DEFAULT_STALL_THRESHOLD_MS in the metering module).
//   * Stateless, read-time derivation (the node-skeleton pattern):
//     nothing is persisted, there is no "removed" flag to forget to
//     clear -- a fresh heartbeat makes the very next render include
//     the protocol again. Auto-recovery is structural, not a job.
//   * Supply-zero guard: if removing the stale protocols would
//     leave a link with zero usable servers, the removal is NOT
//     applied for that link (the user keeps the stale entries
//     rather than eating a 403) and the guard hit is logged.
//   * Fail-open on missing evidence: a heartbeat row that is
//     absent, has a null/unparseable last_success_at, or cannot be
//     read at all (table missing, D1 error) NEVER removes a
//     protocol. Removal requires positive evidence: a real
//     last_success_at timestamp older than the threshold. This
//     deliberately diverges from evaluateStall's never_reported
//     verdict -- that one only alerts Yi; this one acts on users,
//     and acting on users requires measured failure, not absence
//     of data (same fail-open caliber as the payment circuit
//     breaker: stale probe data does not trip the breaker).
//   * Scope: node-vultr-jp-01 only (the one production owned
//     node). BWH channels are intentionally NOT covered -- BWH is
//     retired and its entries leaving the secret package is a
//     separate decision, not a side effect of this filter.
//
// RETIREMENT: this light linkage is a bridge until the node
// skeleton path (adopt JP into platform_node_skeleton + flip
// NODE_RENDER_FROM_D1_ENABLED through its three gates) lands.
// When D1 rendering goes live, resolveOwnedServers already removes
// degraded nodes authoritatively -- DELETE this filter and its
// call site in subscription-runtime-routes.mjs in the same change,
// so two removal calibers never run in parallel long-term.

import {
  DEFAULT_STALL_THRESHOLD_MS, NODE_TRAFFIC_NODE_CHANNELS,
} from "./commerce/node-traffic-metering-isolated.mjs";

export const PROTOCOL_HEALTH_NODE_REF = "node-vultr-jp-01";

// Channel ref -> metering collector key. The channel names are
// fixed by NODE_TRAFFIC_NODE_CHANNELS; the protocol suffix is the
// stable part (hy2 / tuic / vless-reality-tcp).
export function collectorKeyForChannel(channelRef) {
  const ref = String(channelRef || "");
  if (ref.endsWith("-hy2")) return "user:hy2";
  if (ref.endsWith("-tuic")) return "user:tuic";
  if (ref.includes("vless")) return "user:vless";
  return null;
}

// channelRef -> { nodeRef, collectorKey } for the covered node.
export const PROTOCOL_HEALTH_CHANNELS = (() => {
  const map = new Map();
  for (const channelRef of
    NODE_TRAFFIC_NODE_CHANNELS[PROTOCOL_HEALTH_NODE_REF] ?? []) {
    const collectorKey = collectorKeyForChannel(channelRef);
    if (collectorKey) {
      map.set(channelRef, { nodeRef: PROTOCOL_HEALTH_NODE_REF, collectorKey });
    }
  }
  return map;
})();

const keyOf = (nodeRef, collectorKey) => `${nodeRef}\0${collectorKey}`;

// Which of the given servers are covered by this filter (owned JP
// protocol entries). Third-party and ad (infoSlot) servers never
// match: their names are not metering channel refs.
export function protocolHealthTargets(servers) {
  const targets = [];
  for (const server of servers || []) {
    const hit = PROTOCOL_HEALTH_CHANNELS.get(server?.name)
      ?? PROTOCOL_HEALTH_CHANNELS.get(server?.id);
    if (hit) targets.push({ server, ...hit });
  }
  return targets;
}

// Pure verdict: the set of (nodeRef, collectorKey) proven stale by
// heartbeat rows. A row proves staleness ONLY when last_success_at
// is a parseable timestamp older than the threshold; null / absent
// / unparseable rows prove nothing (fail-open, see header).
export function staleProtocolKeys(rows, nowMs, thresholdMs = DEFAULT_STALL_THRESHOLD_MS) {
  const stale = new Set();
  for (const row of rows || []) {
    const last = Date.parse(row?.last_success_at ?? "");
    if (!Number.isFinite(last)) continue;
    if (nowMs - last > thresholdMs) {
      stale.add(keyOf(row.node_ref, row.collector_key));
    }
  }
  return stale;
}

// Read the covered nodes' heartbeat rows. Any read failure returns
// an empty stale set with readOk=false: the caller renders
// unfiltered (fail-open) and logs the trace.
export async function loadStaleProtocolKeys(db, nodeRefs, nowMs) {
  const refs = [...new Set(nodeRefs || [])].filter(Boolean);
  if (!db || refs.length === 0) return { stale: new Set(), readOk: true };
  try {
    const marks = refs.map(() => "?").join(", ");
    const { results } = await db.prepare(
      `SELECT node_ref, collector_key, last_success_at
         FROM platform_node_collector_heartbeats
        WHERE node_ref IN (${marks})`).bind(...refs).all();
    return { stale: staleProtocolKeys(results, nowMs), readOk: true };
  } catch {
    return { stale: new Set(), readOk: false };
  }
}

// Apply the filter to a composed server list. Returns the original
// array untouched unless at least one protocol is proven stale AND
// the supply-zero guard allows the removal, so the healthy path is
// byte-identical by construction (same objects, same order).
export async function applyProtocolHealthFilter({ db, servers, nowMs = Date.now() } = {}) {
  const list = servers || [];
  const targets = protocolHealthTargets(list);
  if (targets.length === 0) {
    return { servers: list, removed: [], readOk: true, guarded: false };
  }
  const { stale, readOk } = await loadStaleProtocolKeys(
    db, targets.map((t) => t.nodeRef), nowMs);
  if (!readOk || stale.size === 0) {
    return { servers: list, removed: [], readOk, guarded: false };
  }
  const removed = targets.filter(
    (t) => stale.has(keyOf(t.nodeRef, t.collectorKey)));
  if (removed.length === 0) {
    return { servers: list, removed: [], readOk, guarded: false };
  }
  const removedServers = new Set(removed.map((t) => t.server));
  const kept = list.filter((server) => !removedServers.has(server));
  // Supply-zero guard: never let a health removal take a link from
  // some usable servers to none. Ads (infoSlot) do not count as
  // usable, matching the render path's own availability check.
  const hadUsable = list.some((server) => !server.infoSlot);
  const keptUsable = kept.some((server) => !server.infoSlot);
  if (hadUsable && !keptUsable) {
    return { servers: list, removed, readOk, guarded: true };
  }
  return { servers: kept, removed, readOk, guarded: false };
}
