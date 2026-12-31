// Metering health (2026-12-30). Yi: 流量统计是否正常应当进日志、
// 避免出现计量宕机. Collector heartbeats already alert when a
// collector dies (collector_stall); this module covers the other
// half -- collector alive but user-ledger samples not landing:
//   1. sample freshness (P1): heartbeat fresh + traffic in the
//      window + no user sample in 30 min. With per-protocol
//      counters this judges each channel on its own traffic;
//      without them NIC totals cannot tell which protocol carried
//      the traffic, so a quiet protocol would false-fire -- then
//      only a node-level P1 fires, when every channel with a
//      heartbeat is stale at once. Quiet channels never fire on
//      their own (zero-delta observations insert nothing).
//   2. gap trace (P2): baseline/reset/init events recorded by the
//      metering write path (platform_metering_gap_events, 0043)
//      surface as one P2 per channel per Beijing day, keyed by
//      the event's own Beijing day so crossing midnight inside
//      the 24h lookback does not re-fire under a new key.
//   3. daily reconciliation (P2 on anomaly): user ledger vs NIC
//      ledger per Beijing day per node, persisted; ratio outside
//      the sane band with meaningful NIC volume fires. Missing
//      days inside the backfill window are computed too, so an
//      evaluator stall does not leave permanent holes.
// Freshness needs only pre-0043 tables and always runs; gap and
// reconciliation each skip only when their own 0043 table is
// absent. Metering writes never depend on these tables.

import { reconcileOpsAlerts } from "./ops-alerts.mjs";
import { log } from "./structured-log.mjs";
import { NODE_TRAFFIC_NODE_CHANNELS }
  from "./commerce/node-traffic-metering-isolated.mjs";
import {
  COST_MULTIPLIER_TARGET, costMultiplierStep,
} from "./cost-multiplier.mjs";

export const SAMPLE_STALE_MS = 30 * 60_000;
export const HEARTBEAT_FRESH_MS = 15 * 60_000;
export const MIN_TRAFFIC_BYTES = 1_000_000;
export const RECON_MIN_NIC_BYTES = 100_000_000;
export const RECON_RATIO_MIN = 0.1;
export const RECON_RATIO_MAX = 0.9;
export const RECON_BACKFILL_DAYS = 7;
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

async function meteringHealthTables(db) {
  let names = new Set();
  try {
    const { results } = await db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table'
        AND name IN ('platform_metering_gap_events',
                     'platform_metering_daily_reconciliation')`).all();
    names = new Set((results ?? []).map((r) => r.name));
  } catch (error) {
    log("warn", "metering_health_table_probe_failed", {
      subjectRef: "evaluator:metering_health", errorShape: error,
    });
    return { gap: false, reconciliation: false, multiplier: false };
  }
  // Multiplier column probe is isolated: its failure disables only
  // the multiplier, never gap/reconciliation. It must be a plain
  // SELECT -- the epoch-fenced D1 adapter this evaluator runs
  // behind in production rejects PRAGMA reads
  // (writer_query_method_denied), which silently read as
  // "pre-0045" and kept every multiplier column NULL while
  // reconciliation itself persisted (2026-12-31 acceptance).
  // pragma_table_info as a SELECT is the ops-alerts.mjs precedent.
  let multiplier = false;
  if (names.has("platform_metering_daily_reconciliation")) {
    try {
      const { results } = await db.prepare(
        `SELECT name FROM pragma_table_info(
           'platform_metering_daily_reconciliation')`).all();
      multiplier = (results ?? []).some(
        (c) => c.name === "cost_multiplier_control");
      if (!multiplier) {
        log("warn", "metering_multiplier_columns_absent", {
          subjectRef: "evaluator:metering_health",
        });
      }
    } catch (error) {
      multiplier = false;
      log("warn", "metering_multiplier_probe_failed", {
        subjectRef: "evaluator:metering_health", errorShape: error,
      });
    }
  }
  return {
    gap: names.has("platform_metering_gap_events"),
    reconciliation: names.has("platform_metering_daily_reconciliation"),
    multiplier,
  };
}

export async function evaluateMeteringHealth({
  db, env = {}, now = new Date(), fetchFn,
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const tables = await meteringHealthTables(db);
  const skippedParts = [
    ...(tables.gap ? [] : ["gap"]),
    ...(tables.reconciliation ? [] : ["reconciliation"]),
    // Multiplier is a sub-part of reconciliation: surface it only
    // when reconciliation runs but the multiplier does not
    // (pre-0045 columns or a failed probe), so a silent
    // multiplier outage is visible in the tick result.
    ...(tables.reconciliation && !tables.multiplier
      ? ["multiplier"] : []),
  ];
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
    const channelStates = [];
    for (const channelRef of channels) {
      const collectorKey = collectorKeyForChannel(channelRef);
      const hb = hbByNodeKey.get(`${nodeRef}\0${collectorKey}`);
      if (!hb) continue; // never seen: collector_stall owns it
      const lastSample = await db.prepare(
        `SELECT MAX(observed_at) AS v FROM platform_usage_samples
          WHERE channel_ref = ?`,
      ).bind(channelRef).first().catch(() => null);
      channelStates.push({
        channelRef, collectorKey, hb,
        lastSampleAt: lastSample?.v ?? null,
      });
    }
    if (hasProtocol) {
      // Per-protocol counters attribute traffic, so judge each
      // channel on its own bytes; quiet channels stay quiet.
      for (const state of channelStates) {
        const trafficBytes = protocolBytes.get(state.channelRef) ?? 0;
        const verdict = evaluateSampleFreshness({
          heartbeatAt: state.hb.last_success_at,
          lastSampleAt: state.lastSampleAt,
          trafficBytes, now: at,
        });
        if (verdict.firing) {
          desired.push({
            alertKey: `metering_sample_stale:${state.channelRef}`,
            kind: "metering_sample_stale",
            subjectRef: nodeRef, nodeRef, severity: "P1",
            payload: {
              scope: "channel",
              channelRef: state.channelRef,
              collectorKey: state.collectorKey,
              protocol: protocolForChannel(state.channelRef),
              reason: verdict.reason,
              staleMinutes: verdict.staleMinutes,
              lastSampleAt: state.lastSampleAt,
              lastHeartbeatAt: state.hb.last_success_at,
              trafficBytesWindow: trafficBytes,
              thresholdMinutes: SAMPLE_STALE_MS / 60_000,
            },
          });
        }
      }
    } else if (channelStates.length > 0) {
      // No per-protocol counters: NIC totals say the node carried
      // traffic, not which protocol did. Judging channels one by
      // one would false-fire every quiet protocol, so fire one
      // node-level P1 only when every channel is stale at once
      // (collectors fresh, NIC traffic present, no fresh sample
      // anywhere on the node).
      const trafficBytes = Number(nic?.bytes ?? 0);
      const verdicts = channelStates.map((state) => ({
        state,
        verdict: evaluateSampleFreshness({
          heartbeatAt: state.hb.last_success_at,
          lastSampleAt: state.lastSampleAt,
          trafficBytes, now: at,
        }),
      }));
      if (verdicts.every(({ verdict }) => verdict.firing)) {
        const lastSampleAt = channelStates
          .map((s) => s.lastSampleAt).filter(Boolean).sort().at(-1) ?? null;
        desired.push({
          alertKey: `metering_sample_stale:${nodeRef}`,
          kind: "metering_sample_stale",
          subjectRef: nodeRef, nodeRef, severity: "P1",
          payload: {
            scope: "node",
            channelRefs: channelStates.map((s) => s.channelRef),
            protocols: channelStates.map(
              (s) => protocolForChannel(s.channelRef)),
            reason: "collectors_alive_all_samples_stale",
            staleMinutes: lastSampleAt
              ? Math.round((at.getTime() - Date.parse(lastSampleAt)) / 60_000)
              : null,
            lastSampleAt,
            trafficBytesWindow: trafficBytes,
            thresholdMinutes: SAMPLE_STALE_MS / 60_000,
          },
        });
      }
    }
  }

  // 2) Gap trace: one P2 per channel per Beijing day, keyed by
  // the event's own Beijing day. The 24h lookback keeps it
  // desired for a day; keying by event day (not evaluation day)
  // means crossing midnight does not re-fire it as a new alert.
  if (tables.gap) {
    const gapRows = (await db.prepare(
      `SELECT channel_ref, event_kind,
              date(created_at, '+8 hours') AS beijing_day,
              COUNT(*) AS n,
              MAX(gap_minutes) AS max_gap_minutes,
              MIN(gap_started_at) AS first_gap_started_at,
              MAX(gap_ended_at) AS last_gap_ended_at
         FROM platform_metering_gap_events
        WHERE created_at >= ?
        GROUP BY channel_ref, event_kind, beijing_day`,
    ).bind(new Date(at.getTime() - 24 * 3600_000).toISOString()).all()
      .then((r) => r.results)) ?? [];
    const gapByChannelDay = new Map();
    for (const row of gapRows) {
      const mapKey = `${row.channel_ref}\0${row.beijing_day}`;
      const entry = gapByChannelDay.get(mapKey) ?? {
        channelRef: row.channel_ref, beijingDay: row.beijing_day,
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
      gapByChannelDay.set(mapKey, entry);
    }
    for (const entry of gapByChannelDay.values()) {
      const nodeRef = Object.entries(NODE_TRAFFIC_NODE_CHANNELS)
        .find(([, channels]) => channels.includes(entry.channelRef))?.[0]
        ?? null;
      desired.push({
        alertKey: `metering_gap:${entry.channelRef}:${entry.beijingDay}`,
        kind: "metering_gap",
        subjectRef: nodeRef ?? entry.channelRef, nodeRef, severity: "P2",
        payload: {
          channelRef: entry.channelRef,
          protocol: protocolForChannel(entry.channelRef),
          beijingDay: entry.beijingDay,
          events: entry.events, kinds: entry.kinds,
          maxGapMinutes: entry.maxGapMinutes,
          firstGapStartedAt: entry.firstGapStartedAt,
          lastGapEndedAt: entry.lastGapEndedAt,
        },
      });
    }
  }

  // 3) Daily reconciliation, persisted. Yesterday and the day
  // before always recompute (late samples); older missing days
  // inside the backfill window compute once, so an evaluator
  // stall leaves no permanent holes. Anomaly alerts stay desired
  // while their day is inside the window (P2 never renotifies).
  const reconciliations = [];
  if (tables.reconciliation) {
    const windows = [];
    for (let offset = -RECON_BACKFILL_DAYS; offset <= -1; offset += 1) {
      windows.push({ offset, ...beijingDayWindow(at, offset) });
    }
    for (const [nodeRef, channels] of Object.entries(NODE_TRAFFIC_NODE_CHANNELS)) {
      const existing = new Set(((await db.prepare(
        `SELECT beijing_day FROM platform_metering_daily_reconciliation
          WHERE node_ref = ? AND beijing_day >= ? AND beijing_day <= ?`,
      ).bind(nodeRef, windows[0].beijingDay,
        windows.at(-1).beijingDay).all()
        .then((r) => r.results)) ?? []).map((r) => r.beijing_day));
      // Cost-multiplier state seeds from the last row before the
      // window; the whole window then recomputes sequentially
      // every tick, so late samples and re-runs are idempotent
      // (cumulative gap D is derived, never double-accumulated).
      let multiplierState = {
        control: COST_MULTIPLIER_TARGET, gapBytes: 0,
        windowUserBytes: 0, windowExitBytes: 0,
        // Raw suggestions of the prior days for the 3-day
        // median (window stability). Seeded from the last two
        // persisted control values before the window -- the
        // closest persisted proxy; inside the window the exact
        // raw suggestions are carried day to day.
        suggestions: [],
      };
      if (tables.multiplier) {
        const seeds = await db.prepare(
          `SELECT cost_multiplier_control, cumulative_gap_bytes
             FROM platform_metering_daily_reconciliation
            WHERE node_ref = ? AND beijing_day < ?
              AND cost_multiplier_control IS NOT NULL
              AND (multiplier_status IS NULL
                   OR multiplier_status <> 'frozen')
            ORDER BY beijing_day DESC LIMIT 2`,
        ).bind(nodeRef, windows[0].beijingDay).all()
          .then((r) => r.results).catch(() => null);
        if (seeds?.length) {
          multiplierState.control =
            Number(seeds[0].cost_multiplier_control);
          multiplierState.gapBytes =
            Number(seeds[0].cumulative_gap_bytes ?? 0);
          multiplierState.suggestions = seeds
            .map((row) => Number(row.cost_multiplier_control))
            .filter(Number.isFinite).reverse();
        }
      }
      for (const win of windows) {
        if (!tables.multiplier
            && win.offset < -2 && existing.has(win.beijingDay)) continue;
        const placeholders = channels.map(() => "?").join(",");
        const user = await db.prepare(
          `SELECT COALESCE(SUM(upload_bytes), 0) AS up,
                  COALESCE(SUM(download_bytes), 0) AS down,
                  COUNT(*) AS rows
             FROM platform_usage_samples
            WHERE channel_ref IN (${placeholders})
              AND observed_at >= ? AND observed_at < ?`,
        ).bind(...channels, win.startIso, win.endIso).first();
        const perProtocol = {};
        for (const channelRef of channels) {
          const row = await db.prepare(
            `SELECT COALESCE(SUM(total_bytes), 0) AS bytes, COUNT(*) AS rows
               FROM platform_usage_samples
              WHERE channel_ref = ? AND observed_at >= ? AND observed_at < ?`,
          ).bind(channelRef, win.startIso, win.endIso).first();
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
        ).bind(nodeRef, win.startIso, win.endIso).first();
        const userBytes = Number(user?.up ?? 0) + Number(user?.down ?? 0);
        const nicBytes = Number(nic?.rx ?? 0) + Number(nic?.tx ?? 0);
        const { verdict, ratio } = reconciliationVerdict({ userBytes, nicBytes });
        // Dynamic cost multiplier: exit = NIC tx (provider bills
        // outbound only). Gap-event days and anomaly/insufficient
        // verdicts freeze control and pause the integral.
        let multiplier = null;
        if (tables.multiplier) {
          multiplierState.windowUserBytes += userBytes;
          multiplierState.windowExitBytes += Number(nic?.tx ?? 0);
          let gapDay = false;
          if (tables.gap) {
            const placeholders2 = channels.map(() => "?").join(",");
            const gapRow = await db.prepare(
              `SELECT COUNT(*) AS n FROM platform_metering_gap_events
                WHERE channel_ref IN (${placeholders2})
                  AND date(created_at, '+8 hours') = ?`,
            ).bind(...channels, win.beijingDay).first().catch(() => null);
            gapDay = Number(gapRow?.n ?? 0) > 0;
          }
          multiplier = costMultiplierStep({
            userBytes, exitBytes: Number(nic?.tx ?? 0),
            windowUserBytes: multiplierState.windowUserBytes,
            windowExitBytes: multiplierState.windowExitBytes,
            previousControl: multiplierState.control,
            previousGapBytes: multiplierState.gapBytes,
            previousSuggestions: multiplierState.suggestions,
            frozen: gapDay || verdict !== "ok",
          });
          multiplierState.control = multiplier.costMultiplierControl;
          multiplierState.gapBytes = multiplier.cumulativeGapBytes;
          if (Number.isFinite(multiplier.costMultiplierSuggested)) {
            multiplierState.suggestions = [
              ...multiplierState.suggestions,
              multiplier.costMultiplierSuggested,
            ].slice(-2);
          }
        }
        const baseValues = [win.beijingDay, nodeRef,
          Number(user?.up ?? 0), Number(user?.down ?? 0),
          Number(user?.rows ?? 0), Number(nic?.rx ?? 0),
          Number(nic?.tx ?? 0), JSON.stringify(perProtocol),
          ratio, verdict, at.toISOString(), at.toISOString()];
        if (multiplier) {
          await db.batch([db.prepare(
            `INSERT INTO platform_metering_daily_reconciliation
               (beijing_day, node_ref, user_upload_bytes,
                user_download_bytes, user_sample_rows, nic_rx_bytes,
                nic_tx_bytes, protocol_json, user_to_nic_ratio,
                verdict, created_at, updated_at,
                cost_multiplier_observed, cost_multiplier_target,
                cost_multiplier_control, cumulative_gap_bytes,
                gap_delta_bytes, multiplier_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(beijing_day, node_ref) DO UPDATE SET
               user_upload_bytes = excluded.user_upload_bytes,
               user_download_bytes = excluded.user_download_bytes,
               user_sample_rows = excluded.user_sample_rows,
               nic_rx_bytes = excluded.nic_rx_bytes,
               nic_tx_bytes = excluded.nic_tx_bytes,
               protocol_json = excluded.protocol_json,
               user_to_nic_ratio = excluded.user_to_nic_ratio,
               verdict = excluded.verdict,
               updated_at = excluded.updated_at,
               cost_multiplier_observed =
                 excluded.cost_multiplier_observed,
               cost_multiplier_target = excluded.cost_multiplier_target,
               cost_multiplier_control =
                 excluded.cost_multiplier_control,
               cumulative_gap_bytes = excluded.cumulative_gap_bytes,
               gap_delta_bytes = excluded.gap_delta_bytes,
               multiplier_status = excluded.multiplier_status`,
          ).bind(...baseValues, multiplier.costMultiplierObserved,
            multiplier.costMultiplierTarget,
            multiplier.costMultiplierControl,
            multiplier.cumulativeGapBytes, multiplier.gapDeltaBytes,
            multiplier.multiplierStatus)]);
        } else {
          await db.batch([db.prepare(
            `INSERT INTO platform_metering_daily_reconciliation
               (beijing_day, node_ref, user_upload_bytes,
                user_download_bytes, user_sample_rows, nic_rx_bytes,
                nic_tx_bytes, protocol_json, user_to_nic_ratio,
                verdict, created_at, updated_at)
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
          ).bind(...baseValues)]);
        }
        reconciliations.push({
          nodeRef, beijingDay: win.beijingDay, verdict, ratio,
          userBytes, nicBytes, ...(multiplier ?? {}),
        });
        if (multiplier?.multiplierStatus === "red") {
          desired.push({
            alertKey:
              `metering_multiplier:${nodeRef}:${win.beijingDay}`,
            kind: "metering_reconciliation",
            subjectRef: nodeRef, nodeRef, severity: "P2",
            payload: {
              beijingDay: win.beijingDay, multiplier: true,
              costMultiplierObserved:
                multiplier.costMultiplierObserved,
              costMultiplierTarget: multiplier.costMultiplierTarget,
              costMultiplierControl:
                multiplier.costMultiplierControl,
              cumulativeGapBytes: multiplier.cumulativeGapBytes,
            },
          });
        }
      }
      const anomalies = (await db.prepare(
        `SELECT * FROM platform_metering_daily_reconciliation
          WHERE node_ref = ? AND verdict = 'anomaly'
            AND beijing_day >= ? AND beijing_day <= ?`,
      ).bind(nodeRef, windows[0].beijingDay,
        windows.at(-1).beijingDay).all()
        .then((r) => r.results)) ?? [];
      for (const row of anomalies) {
        desired.push({
          alertKey: `metering_reconciliation:${nodeRef}:${row.beijing_day}`,
          kind: "metering_reconciliation",
          subjectRef: nodeRef, nodeRef, severity: "P2",
          payload: {
            beijingDay: row.beijing_day,
            ratio: row.user_to_nic_ratio,
            userBytes: Number(row.user_upload_bytes)
              + Number(row.user_download_bytes),
            nicBytes: Number(row.nic_rx_bytes) + Number(row.nic_tx_bytes),
            userSampleRows: Number(row.user_sample_rows),
          },
        });
      }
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
  return {
    desired: desired.map((d) => d.alertKey), reconciliations,
    skippedParts, ...result,
  };
}
