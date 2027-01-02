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
//   2. gap trace (P2): baseline/reset events recorded by the
//      metering write path (platform_metering_gap_events, 0043)
//      surface as ONE aggregated P2 per channel (collector) per
//      Beijing day, keyed by the event's own Beijing day so
//      crossing midnight inside the 24h lookback does not
//      re-fire under a new key. One collector restart resets
//      every credential counter at once (Japan VLESS: 11
//      credentials, one restart) -- the payload carries the
//      affected credential count and the summed waived-byte
//      estimate, so it reads as one incident, not N stalls.
//      cursor_initialized (new credential) is trace only and
//      never alerts, freezes the multiplier, or counts as a gap.
//   3. daily reconciliation (P2 on anomaly): user ledger vs NIC
//      ledger per Beijing day per node, persisted; ratio outside
//      the sane band with meaningful NIC volume fires. Missing
//      days inside the backfill window are computed too, so an
//      evaluator stall does not leave permanent holes. A first /
//      half-covered day (NIC coverage below the full-day
//      thresholds) freezes judgement as insufficient_data /
//      insufficient_sample instead of anomaly/red: partial-day
//      ratios are not measurements (Japan first day 1.329 on a
//      half day, ~1.24 on the full days after).
// Freshness needs only pre-0043 tables and always runs; gap and
// reconciliation each skip only when their own 0043 table is
// absent. Metering writes never depend on these tables.
// The 0056 NIC-side per-protocol split (nic_protocol_json on the
// reconciliation row) is a best-effort diagnostic bypass on top
// of the reconciliation persist: it aggregates only
// counter_kind='protocol' samples, is self-probed by column, and
// a failure only logs -- verdict, ratio and every multiplier
// input keep reading the counter_kind='nic' sums exactly as
// before and never read the split column.

import { reconcileOpsAlerts } from "./ops-alerts.mjs";
import { log } from "./structured-log.mjs";
import { NODE_TRAFFIC_NODE_CHANNELS }
  from "./commerce/node-traffic-metering-isolated.mjs";
import {
  COST_MULTIPLIER_TARGET, convergeControlToAnchor, costMultiplierStep,
} from "./cost-multiplier.mjs";
import { verifySlopeCorrectionShadow } from "./slope-billing.mjs";
import {
  backfillExpiredOverrideEvents, findActiveOverride,
} from "./cost-multiplier-override.mjs";

export const SAMPLE_STALE_MS = 30 * 60_000;
export const HEARTBEAT_FRESH_MS = 15 * 60_000;
export const MIN_TRAFFIC_BYTES = 1_000_000;
export const RECON_MIN_NIC_BYTES = 100_000_000;
export const RECON_RATIO_MIN = 0.1;
export const RECON_RATIO_MAX = 0.9;
export const RECON_BACKFILL_DAYS = 7;
// Full-day coverage thresholds for reconciliation/multiplier
// judgement. NIC samples are minute-level (~1440 rows on a full
// day), so a judged day must span at least 18h from first to
// last NIC sample with at least 180 sample rows. The span is
// the discriminator (a half day, node joined mid-day, spans
// ~12h); the row floor only guards against stray samples
// spanning a day they did not cover, and stays well below even
// a 5-minute cadence (288 rows/day) so a cadence change cannot
// silently freeze judgement forever. A mid-day outage of a few
// hours still leaves a judgeable day -- gap events freeze the
// multiplier for those separately.
export const RECON_MIN_COVERAGE_SPAN_MINUTES = 18 * 60;
export const RECON_MIN_NIC_SAMPLE_ROWS = 180;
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

// Pure coverage verdict (unit-tested): is this day's NIC sample
// coverage close enough to a full day to judge ratios on it?
export function reconciliationCoverage({
  nicSampleRows, firstNicSampleAt, lastNicSampleAt,
}) {
  const rows = Number(nicSampleRows) || 0;
  const firstMs = firstNicSampleAt ? Date.parse(firstNicSampleAt) : NaN;
  const lastMs = lastNicSampleAt ? Date.parse(lastNicSampleAt) : NaN;
  const spanMinutes = Number.isFinite(firstMs) && Number.isFinite(lastMs)
    && lastMs >= firstMs
    ? Math.round((lastMs - firstMs) / 60_000) : null;
  return {
    sufficient: rows >= RECON_MIN_NIC_SAMPLE_ROWS
      && spanMinutes !== null
      && spanMinutes >= RECON_MIN_COVERAGE_SPAN_MINUTES,
    sampleRows: rows,
    spanMinutes,
  };
}

// Pure reconciliation verdict (unit-tested). Proxy traffic crosses
// the NIC twice (rx+tx ~= 2x user bytes), so a healthy ratio sits
// near 0.5; early downlink-only accounting sat far below it.
// Insufficient coverage (first/half day) freezes the verdict as
// insufficient_data; the ratio is still reported as a measured
// fact when volume exists, it just cannot fire anomaly.
// Pure NIC-side protocol split shape (unit-tested): per-protocol
// {rx_bytes, tx_bytes, sample_rows} for the node's channels from
// counter_kind='protocol' sample sums. Every channel's protocol
// is present (zeros when the node reported no protocol samples
// that day), so consumers never guess whether a missing key
// means zero or unmeasured -- the sample_rows count carries it.
export function buildNicProtocolSplit(channels, rows) {
  const byChannel = new Map(
    (rows ?? []).map((row) => [row.channel_ref, row]));
  const out = {};
  for (const channelRef of channels ?? []) {
    const row = byChannel.get(channelRef);
    out[protocolForChannel(channelRef)] = {
      rx_bytes: Number(row?.rx ?? 0),
      tx_bytes: Number(row?.tx ?? 0),
      sample_rows: Number(row?.sample_rows ?? 0),
    };
  }
  return out;
}

export function reconciliationVerdict({
  userBytes, nicBytes, coverageSufficient = true,
}) {
  if (!(Number(nicBytes) >= RECON_MIN_NIC_BYTES)) {
    return { verdict: "insufficient_data", ratio: null };
  }
  const ratio = Number(userBytes) / Number(nicBytes);
  if (!coverageSufficient) {
    return { verdict: "insufficient_data", ratio };
  }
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
                     'platform_metering_daily_reconciliation',
                     'platform_cost_multiplier_overrides',
                     'platform_cost_multiplier_override_events')`).all();
    names = new Set((results ?? []).map((r) => r.name));
  } catch (error) {
    log("warn", "metering_health_table_probe_failed", {
      subjectRef: "evaluator:metering_health", errorShape: error,
    });
    return {
      gap: false, reconciliation: false, multiplier: false,
      coverage: false, overrides: false, nicProtocol: false,
    };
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
  // 0048 coverage columns double as the marker that the widened
  // multiplier_status CHECK ('insufficient_sample') exists.
  // Pre-0048 an insufficient-sample day persists as 'frozen'
  // (same freeze semantics, older label) instead of violating
  // the 0045 CHECK and failing the whole tick.
  let coverage = false;
  // 0056 split column: probed with the same column list; absent
  // (pre-0056 deploy window) only the split persist disables.
  let nicProtocol = false;
  if (names.has("platform_metering_daily_reconciliation")) {
    try {
      const { results } = await db.prepare(
        `SELECT name FROM pragma_table_info(
           'platform_metering_daily_reconciliation')`).all();
      const columns = new Set((results ?? []).map((c) => c.name));
      multiplier = columns.has("cost_multiplier_control");
      coverage = columns.has("coverage_nic_sample_rows");
      nicProtocol = columns.has("nic_protocol_json");
      if (!multiplier) {
        log("warn", "metering_multiplier_columns_absent", {
          subjectRef: "evaluator:metering_health",
        });
      }
    } catch (error) {
      multiplier = false;
      coverage = false;
      nicProtocol = false;
      log("warn", "metering_multiplier_probe_failed", {
        subjectRef: "evaluator:metering_health", errorShape: error,
      });
    }
  }
  return {
    gap: names.has("platform_metering_gap_events"),
    reconciliation: names.has("platform_metering_daily_reconciliation"),
    multiplier,
    coverage,
    nicProtocol,
    // Operator override (0053): both tables or neither. Absent
    // (pre-0053 deploy window) the evaluator behaves exactly as
    // before -- overrides are an input, never a requirement.
    overrides: names.has("platform_cost_multiplier_overrides")
      && names.has("platform_cost_multiplier_override_events"),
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
    // Same surfacing for the 0056 split column (pre-0056 deploy
    // window or a failed probe): the split being off must be
    // visible, never a silent gap in the diagnostic series.
    ...(tables.reconciliation && !tables.nicProtocol
      ? ["nic_protocol"] : []),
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

  // 2) Gap trace: ONE aggregated P2 per channel (collector) per
  // Beijing day, keyed by the event's own Beijing day. The 6h
  // lookback keeps it desired for hours, not a full day (the gap
  // rows stay in the trace table and reconciliation); keying by event day
  // (not evaluation day) means crossing midnight does not
  // re-fire it as a new alert. A collector restart resets every
  // credential counter in the same batch: those rows aggregate
  // into this single alert with the affected credential count
  // and summed waived estimate, never one alert per credential.
  // cursor_initialized is excluded: a new credential starting
  // its cursor is not a metering gap (trace row only).
  if (tables.gap) {
    const gapRows = (await db.prepare(
      `SELECT channel_ref,
              date(created_at, '+8 hours') AS beijing_day,
              COUNT(*) AS n,
              SUM(event_kind = 'counter_reset_detected') AS resets,
              SUM(event_kind = 'baseline_recorded') AS baselines,
              SUM(event_kind = 'baseline_discarded') AS discards,
              COUNT(DISTINCT credential_digest) AS credentials,
              MAX(gap_minutes) AS max_gap_minutes,
              MIN(gap_started_at) AS first_gap_started_at,
              MAX(gap_ended_at) AS last_gap_ended_at,
              SUM(waived_upload_bytes) AS waived_up,
              SUM(waived_download_bytes) AS waived_down,
              SUM(waived_upload_bytes IS NULL
                  AND waived_download_bytes IS NULL)
                AS waived_unknown_events
         FROM platform_metering_gap_events
        WHERE created_at >= ?
          AND event_kind <> 'cursor_initialized'
        GROUP BY channel_ref, beijing_day`,
    ).bind(new Date(at.getTime() - 6 * 3600_000).toISOString()).all()
      .then((r) => r.results)) ?? [];
    for (const row of gapRows) {
      const nodeRef = Object.entries(NODE_TRAFFIC_NODE_CHANNELS)
        .find(([, channels]) => channels.includes(row.channel_ref))?.[0]
        ?? null;
      const kinds = {};
      if (Number(row.resets) > 0) {
        kinds.counter_reset_detected = Number(row.resets);
      }
      if (Number(row.baselines) > 0) {
        kinds.baseline_recorded = Number(row.baselines);
      }
      if (Number(row.discards) > 0) {
        kinds.baseline_discarded = Number(row.discards);
      }
      desired.push({
        alertKey: `metering_gap:${row.channel_ref}:${row.beijing_day}`,
        kind: "metering_gap",
        subjectRef: nodeRef ?? row.channel_ref, nodeRef, severity: "P2",
        payload: {
          channelRef: row.channel_ref,
          protocol: protocolForChannel(row.channel_ref),
          beijingDay: row.beijing_day,
          events: Number(row.n), kinds,
          // Distinct credentials behind the batch (digest count;
          // NULL digests on synthetic rows count as none).
          affectedCredentials: Number(row.credentials ?? 0),
          maxGapMinutes: row.max_gap_minutes != null
            ? Number(row.max_gap_minutes) : null,
          firstGapStartedAt: row.first_gap_started_at,
          lastGapEndedAt: row.last_gap_ended_at,
          // Summed waived estimate; NULL when every event's
          // waived bytes are unknown (never a fabricated 0).
          waivedUploadBytes: row.waived_up != null
            ? Number(row.waived_up) : null,
          waivedDownloadBytes: row.waived_down != null
            ? Number(row.waived_down) : null,
          waivedUnknownEvents: Number(row.waived_unknown_events ?? 0),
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
                   OR multiplier_status NOT IN
                     ('frozen', 'insufficient_sample'))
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
      // Operator override (0053): loaded once per node per tick.
      // Expiry events backfill first (exactly one per override,
      // NOT EXISTS-guarded), then the active override -- if any --
      // is honoured by every day recomputed in this tick. A
      // broken override source degrades to "no override" with a
      // warn log: the deterministic judgement must never depend
      // on the override tables being readable.
      let activeOverride = null;
      if (tables.overrides) {
        try {
          await backfillExpiredOverrideEvents(
            db, nodeRef, at.toISOString());
          activeOverride = await findActiveOverride(
            db, nodeRef, at.toISOString());
        } catch (error) {
          activeOverride = null;
          log("warn", "metering_multiplier_override_unavailable", {
            subjectRef: "evaluator:metering_health", errorShape: error,
          });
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
                  COALESCE(SUM(tx_delta_bytes), 0) AS tx,
                  COUNT(*) AS sample_rows,
                  MIN(observed_at) AS first_sample_at,
                  MAX(observed_at) AS last_sample_at
             FROM platform_node_traffic_samples
            WHERE node_ref = ? AND counter_kind = 'nic'
              AND observed_at >= ? AND observed_at < ?`,
        ).bind(nodeRef, win.startIso, win.endIso).first();
        const userBytes = Number(user?.up ?? 0) + Number(user?.down ?? 0);
        const nicBytes = Number(nic?.rx ?? 0) + Number(nic?.tx ?? 0);
        // First / half-covered day: freeze judgement (see
        // RECON_MIN_COVERAGE_* thresholds). The day's numbers
        // still persist; only anomaly/red judgement waits for a
        // full day.
        const coverage = reconciliationCoverage({
          nicSampleRows: nic?.sample_rows,
          firstNicSampleAt: nic?.first_sample_at,
          lastNicSampleAt: nic?.last_sample_at,
        });
        const { verdict, ratio } = reconciliationVerdict({
          userBytes, nicBytes, coverageSufficient: coverage.sufficient,
        });
        // Dynamic cost multiplier: exit = NIC tx (provider bills
        // outbound only). Gap-event days and anomaly/insufficient
        // verdicts freeze control and pause the integral.
        // Insufficient-coverage days additionally stay OUT of the
        // smoothing window: a partial first day must not skew
        // the smoothed ratio of the full days after it.
        let multiplier = null;
        let dayOverrideId = null;
        if (tables.multiplier) {
          if (coverage.sufficient) {
            multiplierState.windowUserBytes += userBytes;
            multiplierState.windowExitBytes += Number(nic?.tx ?? 0);
          }
          let gapDay = false;
          if (tables.gap) {
            const placeholders2 = channels.map(() => "?").join(",");
            const gapRow = await db.prepare(
              `SELECT COUNT(*) AS n FROM platform_metering_gap_events
                WHERE channel_ref IN (${placeholders2})
                  AND event_kind <> 'cursor_initialized'
                  AND date(created_at, '+8 hours') = ?`,
            ).bind(...channels, win.beijingDay).first().catch(() => null);
            gapDay = Number(gapRow?.n ?? 0) > 0;
          }
          // Operator override (0053): while one is active for
          // this node, the EXTERNAL freeze input (gap day /
          // non-ok verdict) is exempted -- the step runs with
          // frozen=false. The step's internal sanity guards
          // (minimum volume, observed band) and the
          // insufficient-sample freeze are NOT exempted: an
          // override asserts the freeze is dirty data, it cannot
          // manufacture a measurement out of no data. A red
          // result under an active override is capped at yellow
          // with the same convergence formula the step applies
          // to natural yellow days, so the correction layer can
          // only converge toward the anchor, never expand, and
          // never wash green. The override id is recorded on
          // the day only when the exemption actually fed the
          // step (sufficient coverage + a freeze input to
          // exempt); on insufficient days the operative freeze
          // is the unexempted coverage one, so no id is claimed.
          const rawFrozen = gapDay || verdict !== "ok";
          const exempted = Boolean(activeOverride)
            && coverage.sufficient && rawFrozen;
          dayOverrideId = exempted ? activeOverride.id : null;
          multiplier = costMultiplierStep({
            userBytes, exitBytes: Number(nic?.tx ?? 0),
            windowUserBytes: multiplierState.windowUserBytes,
            windowExitBytes: multiplierState.windowExitBytes,
            previousControl: multiplierState.control,
            previousGapBytes: multiplierState.gapBytes,
            previousSuggestions: multiplierState.suggestions,
            frozen: exempted ? false : rawFrozen,
            insufficientSample: !coverage.sufficient,
          });
          if (activeOverride && multiplier.multiplierStatus === "red") {
            multiplier = {
              ...multiplier,
              costMultiplierControl: convergeControlToAnchor(
                multiplier.costMultiplierControl,
                multiplierState.control,
                multiplier.costMultiplierTarget),
              multiplierStatus: "yellow",
            };
          }
          // Strict cap (Yi ruling 2027-01-01, review follow-up):
          // a day the override ACTUALLY fed (override id claimed)
          // may not land green either. The exemption removed a
          // freeze input; it did not certify the day's
          // observation, and green would book the correction
          // layer in full on an operator's say-so. Cap at yellow
          // with the same convergence formula, so the correction
          // layer can only converge on such a day. Days the
          // override did not touch keep the law's own verdict,
          // green included.
          if (dayOverrideId && multiplier.multiplierStatus === "green") {
            multiplier = {
              ...multiplier,
              costMultiplierControl: convergeControlToAnchor(
                multiplier.costMultiplierControl,
                multiplierState.control,
                multiplier.costMultiplierTarget),
              multiplierStatus: "yellow",
            };
          }
          if (dayOverrideId) {
            multiplier = {
              ...multiplier, costMultiplierOverrideId: dayOverrideId,
            };
          }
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
          // Pre-0048 the status CHECK has no
          // 'insufficient_sample'; persist the same freeze under
          // the older 'frozen' label until 0048 lands.
          const persistedStatus =
            multiplier.multiplierStatus === "insufficient_sample"
              && !tables.coverage
              ? "frozen" : multiplier.multiplierStatus;
          const multiplierValues = [...baseValues,
            multiplier.costMultiplierObserved,
            multiplier.costMultiplierTarget,
            multiplier.costMultiplierControl,
            multiplier.cumulativeGapBytes, multiplier.gapDeltaBytes,
            persistedStatus];
          if (tables.coverage) {
            await db.batch([db.prepare(
              `INSERT INTO platform_metering_daily_reconciliation
                 (beijing_day, node_ref, user_upload_bytes,
                  user_download_bytes, user_sample_rows, nic_rx_bytes,
                  nic_tx_bytes, protocol_json, user_to_nic_ratio,
                  verdict, created_at, updated_at,
                  cost_multiplier_observed, cost_multiplier_target,
                  cost_multiplier_control, cumulative_gap_bytes,
                  gap_delta_bytes, multiplier_status${tables.overrides
                    ? ", cost_multiplier_override_id" : ""},
                  coverage_nic_sample_rows, coverage_span_minutes)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${tables.overrides
                    ? ", ?" : ""}, ?, ?)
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
                 cost_multiplier_target =
                   excluded.cost_multiplier_target,
                 cost_multiplier_control =
                   excluded.cost_multiplier_control,
                 cumulative_gap_bytes = excluded.cumulative_gap_bytes,
                 gap_delta_bytes = excluded.gap_delta_bytes,
                 multiplier_status = excluded.multiplier_status,${tables.overrides
                   ? `
                 cost_multiplier_override_id =
                   excluded.cost_multiplier_override_id,` : ""}
                 coverage_nic_sample_rows =
                   excluded.coverage_nic_sample_rows,
                 coverage_span_minutes =
                   excluded.coverage_span_minutes`,
            ).bind(...multiplierValues,
              ...(tables.overrides ? [dayOverrideId] : []),
              coverage.sampleRows, coverage.spanMinutes)]);
          } else {
            await db.batch([db.prepare(
              `INSERT INTO platform_metering_daily_reconciliation
                 (beijing_day, node_ref, user_upload_bytes,
                  user_download_bytes, user_sample_rows, nic_rx_bytes,
                  nic_tx_bytes, protocol_json, user_to_nic_ratio,
                  verdict, created_at, updated_at,
                  cost_multiplier_observed, cost_multiplier_target,
                  cost_multiplier_control, cumulative_gap_bytes,
                  gap_delta_bytes, multiplier_status${tables.overrides
                    ? ", cost_multiplier_override_id" : ""})
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${tables.overrides
                    ? ", ?" : ""})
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
                 cost_multiplier_target =
                   excluded.cost_multiplier_target,
                 cost_multiplier_control =
                   excluded.cost_multiplier_control,
                 cumulative_gap_bytes = excluded.cumulative_gap_bytes,
                 gap_delta_bytes = excluded.gap_delta_bytes,
                 multiplier_status = excluded.multiplier_status${tables.overrides
                   ? `,
                 cost_multiplier_override_id =
                   excluded.cost_multiplier_override_id` : ""}`,
            ).bind(...multiplierValues,
              ...(tables.overrides ? [dayOverrideId] : []))]);
          }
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
        // Frozen correction shadow verification (0054): a day
        // this tick judged sound (green/yellow -- sufficient
        // coverage, no freeze input, in-band observation) has
        // been reconciled, so any unverified frozen correction
        // shadow recorded under its Beijing day flips to
        // verified and enters the difference report's verified
        // shadow aggregate. Best-effort: the helper self-probes
        // the 0054 column, and a failure only logs -- the
        // day's judgement never depends on the ledger.
        if (multiplier
            && (multiplier.multiplierStatus === "green"
              || multiplier.multiplierStatus === "yellow")) {
          try {
            await verifySlopeCorrectionShadow(db, {
              nodeRef, beijingDay: win.beijingDay,
            });
          } catch (error) {
            log("warn", "slope_correction_verify_failed", {
              subjectRef: "evaluator:metering_health",
              errorShape: error,
            });
          }
        }
        // NIC-side per-protocol split (0056), best-effort: sums
        // ONLY this day's counter_kind='protocol' samples per
        // channel and stores them on the row just persisted.
        // Nothing above reads these samples -- verdict, ratio,
        // coverage and every multiplier input come from the
        // 'nic' sums and the user ledger -- and nothing later
        // reads the column back into a judgement. A failure
        // only logs; the day's reconciliation stands.
        let nicProtocol = null;
        if (tables.nicProtocol) {
          try {
            const protoRows = (await db.prepare(
              `SELECT channel_ref,
                      COALESCE(SUM(rx_delta_bytes), 0) AS rx,
                      COALESCE(SUM(tx_delta_bytes), 0) AS tx,
                      COUNT(*) AS sample_rows
                 FROM platform_node_traffic_samples
                WHERE node_ref = ? AND counter_kind = 'protocol'
                  AND observed_at >= ? AND observed_at < ?
                GROUP BY channel_ref`,
            ).bind(nodeRef, win.startIso, win.endIso).all()
              .then((r) => r.results)) ?? [];
            nicProtocol = buildNicProtocolSplit(channels, protoRows);
            await db.prepare(
              `UPDATE platform_metering_daily_reconciliation
                  SET nic_protocol_json = ?
                WHERE beijing_day = ? AND node_ref = ?`,
            ).bind(JSON.stringify(nicProtocol),
              win.beijingDay, nodeRef).run();
          } catch (error) {
            nicProtocol = null;
            log("warn", "metering_nic_protocol_persist_failed", {
              subjectRef: "evaluator:metering_health",
              errorShape: error,
            });
          }
        }
        reconciliations.push({
          nodeRef, beijingDay: win.beijingDay, verdict, ratio,
          userBytes, nicBytes,
          coverageSufficient: coverage.sufficient,
          coverageNicSampleRows: coverage.sampleRows,
          coverageSpanMinutes: coverage.spanMinutes,
          ...(nicProtocol ? { nicProtocol } : {}),
          ...(multiplier ?? {}),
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
