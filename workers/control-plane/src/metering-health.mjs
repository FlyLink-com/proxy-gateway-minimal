// Metering health (2026-12-30). Yi: 流量统计是否正常应当进日志、
// 避免出现计量宕机. Collector heartbeats already alert when a
// collector dies (collector_stall); this module covers the other
// half -- collector alive but user-ledger samples not landing:
//   1. sample freshness (P1): heartbeat fresh + node traffic in
//      the window + no user sample for the channel in 30 min.
//      Quiet channels do not fire (no traffic, no samples is
//      normal: zero-delta observations insert nothing).
//   2. gap trace (P2): baseline/reset/init events recorded by the
//      metering write path (platform_metering_gap_events, 0043)
//      surface as one P2 per channel per Beijing day.
//   3. daily reconciliation (P2 on anomaly): yesterday (Beijing)
//      user ledger vs NIC ledger per node, persisted; ratio
//      outside the sane band with meaningful NIC volume fires.
// Pre-0043 the evaluator skips cleanly; metering writes never
// depend on these tables.

import { reconcileOpsAlerts } from "./ops-alerts.mjs";
import { log } from "./structured-log.mjs";
import { NODE_TRAFFIC_NODE_CHANNELS }
  from "./commerce/node-traffic-metering-isolated.mjs";

export const SAMPLE_STALE_MS = 30 * 60_000;
export const HEARTBEAT_FRESH_MS = 15 * 60_000;
export const MIN_TRAFFIC_BYTES = 1_000_000;
export const RECON_MIN_NIC_BYTES = 100_000_000;
export const RECON_RATIO_MIN = 0.1;
export const RECON_RATIO_MAX = 0.9;
export const METERING_HEALTH_KINDS = Object.freeze([
  "metering_sample_stale", "metering_gap", "metering_reconciliation",
]);

const COLLECTOR_BY_SUFFIX = [
  ["-hy2", "user:hy2"],
  ["-tuic", "user:tuic"],
  ["-vless-reality-tcp", "user:vless"],
];
export function collectorKeyForChannel(channelRef) {
  for (const [suffix, key] of COLLECTOR_BY_SUFFIX) {
    if (String(channelRef).endsWith(suffix)) return key;
  }
  return null;
}
export function protocolForChannel(channelRef) {
  const key = collectorKeyForChannel(channelRef);
  return key ? key.slice("user:".length) : "unknown";
}

// Pure freshness verdict (unit-tested).
export function evaluateSampleFreshness({
  heartbeatAt, lastSampleAt, trafficBytes, now,
}) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const hbMs = heartbeatAt ? Date.parse(heartbeatAt) : NaN;
  if (!Number.isFinite(hbMs) || atMs - hbMs > HEARTBEAT_FRESH_MS) {
    return { firing: false, reason: "collector_not_fresh" };
  }
  if (!(Number(trafficBytes) >= MIN_TRAFFIC_BYTES)) {
    return { firing: false, reason: "no_traffic" };
  }
  const sampleMs = lastSampleAt ? Date.parse(lastSampleAt) : NaN;
  if (Number.isFinite(sampleMs) && atMs - sampleMs <= SAMPLE_STALE_MS) {
    return { firing: false, reason: "samples_fresh" };
  }
  return {
    firing: true,
    reason: Number.isFinite(sampleMs)
      ? "collector_alive_samples_stale" : "collector_alive_no_samples",
    staleMinutes: Number.isFinite(sampleMs)
      ? Math.round((atMs - sampleMs) / 60_000) : null,
  };
}

// Pure reconciliation verdict (unit-tested). Proxy traffic crosses
// the NIC twice (rx+tx ~= 2x user bytes), so a healthy ratio sits
// near 0.5; early downlink-only accounting sat far below it.
export function reconciliationVerdict({ userBytes, nicBytes }) {
  if (!(Number(nicBytes) >= RECON_MIN_NIC_BYTES)) {
    return { verdict: "insufficient_data", ratio: null };
  }
  const ratio = Number(userBytes) / Number(nicBytes);
  const anomaly = ratio < RECON_RATIO_MIN || ratio > RECON_RATIO_MAX;
  return { verdict: anomaly ? "anomaly" : "ok", ratio };
}

// Beijing day window [startIso, endIso) for the day containing
// `now` shifted by dayOffset (0 = today, -1 = yesterday).
export function beijingDayWindow(now, dayOffset = 0) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const bj = new Date(atMs + 8 * 3600_000);
  const dayStartBjMs = Date.UTC(
    bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate())
    + dayOffset * 86_400_000;
  const startMs = dayStartBjMs - 8 * 3600_000;
  return {
    beijingDay: new Date(dayStartBjMs).toISOString().slice(0, 10),
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(startMs + 86_400_000).toISOString(),
  };
}

async function hasMeteringHealthTables(db) {
  try {
    const { results } = await db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table'
        AND name IN ('platform_metering_gap_events',
                     'platform_metering_daily_reconciliation')`).all();
    return (results ?? []).length === 2;
  } catch { return false; }
}

export async function evaluateMeteringHealth({
  db, env = {}, now = new Date(), fetchFn,
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  if (!(await hasMeteringHealthTables(db))) {
    return { skipped: "pre_0043" };
  }
  const desired = [];
  const windowStart = new Date(at.getTime() - SAMPLE_STALE_MS).toISOString();

  const heartbeats = (await db.prepare(
    "SELECT * FROM platform_node_collector_heartbeats").all()
    .then((r) => r.results)) ?? [];
  const hbByNodeKey = new Map(heartbeats.map(
    (h) => [`${h.node_ref}\0${h.collector_key}`, h]));

  // 1) Sample freshness per known node/channel.
  for (const [nodeRef, channels] of Object.entries(NODE_TRAFFIC_NODE_CHANNELS)) {
    const nic = await db.prepare(
      `SELECT COALESCE(SUM(rx_delta_bytes + tx_delta_bytes), 0) AS bytes,
              COUNT(*) AS rows
         FROM platform_node_traffic_samples
        WHERE node_ref = ? AND counter_kind = 'nic' AND observed_at >= ?`,
    ).bind(nodeRef, windowStart).first().catch(() => null);
    const protocolRows = (await db.prepare(
      `SELECT channel_ref,
              COALESCE(SUM(rx_delta_bytes + tx_delta_bytes), 0) AS bytes
         FROM platform_node_traffic_samples
        WHERE node_ref = ? AND counter_kind = 'protocol'
          AND observed_at >= ? AND channel_ref IS NOT NULL
        GROUP BY channel_ref`,
    ).bind(nodeRef, windowStart).all().then((r) => r.results)) ?? [];
    const protocolBytes = new Map(
      protocolRows.map((r) => [r.channel_ref, Number(r.bytes)]));
    const hasProtocol = protocolRows.length > 0;
    for (const channelRef of channels) {
      const collectorKey = collectorKeyForChannel(channelRef);
      const hb = hbByNodeKey.get(`${nodeRef}\0${collectorKey}`);
      if (!hb) continue; // never seen: collector_stall owns it
      const lastSample = await db.prepare(
        `SELECT MAX(observed_at) AS v FROM platform_usage_samples
          WHERE channel_ref = ?`,
      ).bind(channelRef).first().catch(() => null);
      const trafficBytes = hasProtocol
        ? (protocolBytes.get(channelRef) ?? 0)
        : Number(nic?.bytes ?? 0);
      const verdict = evaluateSampleFreshness({
        heartbeatAt: hb.last_success_at,
        lastSampleAt: lastSample?.v ?? null,
        trafficBytes, now: at,
      });
      if (verdict.firing) {
        desired.push({
          alertKey: `metering_sample_stale:${channelRef}`,
          kind: "metering_sample_stale",
          subjectRef: nodeRef, nodeRef, severity: "P1",
          payload: {
            channelRef, collectorKey,
            protocol: protocolForChannel(channelRef),
            reason: verdict.reason,
            staleMinutes: verdict.staleMinutes,
            lastSampleAt: lastSample?.v ?? null,
            lastHeartbeatAt: hb.last_success_at,
            trafficBytesWindow: trafficBytes,
            thresholdMinutes: SAMPLE_STALE_MS / 60_000,
          },
        });
      }
    }
  }

  // 2) Gap trace: one P2 per channel per Beijing day (24h lookback
  // keeps it desired for a day, then it resolves on its own).
  const gapRows = (await db.prepare(
    `SELECT channel_ref, event_kind, COUNT(*) AS n,
            MAX(gap_minutes) AS max_gap_minutes,
            MIN(gap_started_at) AS first_gap_started_at,
            MAX(gap_ended_at) AS last_gap_ended_at
       FROM platform_metering_gap_events
      WHERE created_at >= ?
      GROUP BY channel_ref, event_kind`,
  ).bind(new Date(at.getTime() - 24 * 3600_000).toISOString()).all()
    .then((r) => r.results)) ?? [];
  const gapByChannel = new Map();
  for (const row of gapRows) {
    const entry = gapByChannel.get(row.channel_ref) ?? {
      events: 0, kinds: {}, maxGapMinutes: null,
      firstGapStartedAt: null, lastGapEndedAt: null,
    };
    entry.events += Number(row.n);
    entry.kinds[row.event_kind] = Number(row.n);
    if (row.max_gap_minutes != null) {
      entry.maxGapMinutes = Math.max(
        entry.maxGapMinutes ?? 0, Number(row.max_gap_minutes));
    }
    entry.firstGapStartedAt ??= row.first_gap_started_at;
    if (row.last_gap_ended_at
        && (!entry.lastGapEndedAt
          || row.last_gap_ended_at > entry.lastGapEndedAt)) {
      entry.lastGapEndedAt = row.last_gap_ended_at;
    }
    gapByChannel.set(row.channel_ref, entry);
  }
  const today = beijingDayWindow(at, 0).beijingDay;
  for (const [channelRef, entry] of gapByChannel) {
    const nodeRef = Object.entries(NODE_TRAFFIC_NODE_CHANNELS)
      .find(([, channels]) => channels.includes(channelRef))?.[0] ?? null;
    desired.push({
      alertKey: `metering_gap:${channelRef}:${today}`,
      kind: "metering_gap",
      subjectRef: nodeRef ?? channelRef, nodeRef, severity: "P2",
      payload: {
        channelRef, protocol: protocolForChannel(channelRef),
        beijingDay: today, ...entry,
      },
    });
  }

  // 3) Daily reconciliation for yesterday (Beijing), persisted.
  const yesterday = beijingDayWindow(at, -1);
  const reconciliations = [];
  for (const [nodeRef, channels] of Object.entries(NODE_TRAFFIC_NODE_CHANNELS)) {
    const placeholders = channels.map(() => "?").join(",");
    const user = await db.prepare(
      `SELECT COALESCE(SUM(upload_bytes), 0) AS up,
              COALESCE(SUM(download_bytes), 0) AS down,
              COUNT(*) AS rows
         FROM platform_usage_samples
        WHERE channel_ref IN (${placeholders})
          AND observed_at >= ? AND observed_at < ?`,
    ).bind(...channels, yesterday.startIso, yesterday.endIso).first();
    const perProtocol = {};
    for (const channelRef of channels) {
      const row = await db.prepare(
        `SELECT COALESCE(SUM(total_bytes), 0) AS bytes, COUNT(*) AS rows
           FROM platform_usage_samples
          WHERE channel_ref = ? AND observed_at >= ? AND observed_at < ?`,
      ).bind(channelRef, yesterday.startIso, yesterday.endIso).first();
      perProtocol[protocolForChannel(channelRef)] = {
        bytes: Number(row?.bytes ?? 0), rows: Number(row?.rows ?? 0),
      };
    }
    const nic = await db.prepare(
      `SELECT COALESCE(SUM(rx_delta_bytes), 0) AS rx,
              COALESCE(SUM(tx_delta_bytes), 0) AS tx
         FROM platform_node_traffic_samples
        WHERE node_ref = ? AND counter_kind = 'nic'
          AND observed_at >= ? AND observed_at < ?`,
    ).bind(nodeRef, yesterday.startIso, yesterday.endIso).first();
    const userBytes = Number(user?.up ?? 0) + Number(user?.down ?? 0);
    const nicBytes = Number(nic?.rx ?? 0) + Number(nic?.tx ?? 0);
    const { verdict, ratio } = reconciliationVerdict({ userBytes, nicBytes });
    await db.batch([db.prepare(
      `INSERT INTO platform_metering_daily_reconciliation
         (beijing_day, node_ref, user_upload_bytes, user_download_bytes,
          user_sample_rows, nic_rx_bytes, nic_tx_bytes, protocol_json,
          user_to_nic_ratio, verdict, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(beijing_day, node_ref) DO UPDATE SET
         user_upload_bytes = excluded.user_upload_bytes,
         user_download_bytes = excluded.user_download_bytes,
         user_sample_rows = excluded.user_sample_rows,
         nic_rx_bytes = excluded.nic_rx_bytes,
         nic_tx_bytes = excluded.nic_tx_bytes,
         protocol_json = excluded.protocol_json,
         user_to_nic_ratio = excluded.user_to_nic_ratio,
         verdict = excluded.verdict,
         updated_at = excluded.updated_at`,
    ).bind(yesterday.beijingDay, nodeRef, Number(user?.up ?? 0),
      Number(user?.down ?? 0), Number(user?.rows ?? 0),
      Number(nic?.rx ?? 0), Number(nic?.tx ?? 0),
      JSON.stringify(perProtocol), ratio, verdict,
      at.toISOString(), at.toISOString())]);
    reconciliations.push({
      nodeRef, beijingDay: yesterday.beijingDay, verdict, ratio,
      userBytes, nicBytes,
    });
    if (verdict === "anomaly") {
      desired.push({
        alertKey: `metering_reconciliation:${nodeRef}:${yesterday.beijingDay}`,
        kind: "metering_reconciliation",
        subjectRef: nodeRef, nodeRef, severity: "P2",
        payload: {
          beijingDay: yesterday.beijingDay, ratio,
          userBytes, nicBytes,
          userSampleRows: Number(user?.rows ?? 0),
        },
      });
    }
  }

  const result = await reconcileOpsAlerts({
    db, env, desired, ownedKinds: [...METERING_HEALTH_KINDS],
    now: at, fetchFn,
  });
  log("info", "metering_health_tick", {
    subjectRef: "evaluator:metering_health",
    desired: desired.length,
    reconciliations: reconciliations.map(
      (r) => `${r.nodeRef}:${r.verdict}`),
  });
  return { desired: desired.map((d) => d.alertKey), reconciliations, ...result };
}
