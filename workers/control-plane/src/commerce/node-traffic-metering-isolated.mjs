// Node-level traffic metering skeleton, phase 1 (2026-12-28).
//
// Second ledger, separate from per-user quota metering: NIC rx/tx
// cumulative counters -> delta samples, collector heartbeats,
// per-node provider quota evaluation and an ops alert outbox.
// Nothing here touches platform_usage_* (user quota) rows, and
// nothing here backfills or re-charges user quota: a counter reset
// or first sight only (re)initializes the cursor, gap traffic is
// dropped by design (clean-restart semantics).
//
// Canonical node identity (phase-1 ruling, JP first):
//   node-vultr-jp-01  -> channel-vultr-jp-01-{hy2,tuic,vless-reality-tcp}
//     (the JP child node registered in platform_edge_registered_nodes)
//   node-bwh-us-a     -> channel-vultr-a-{hy2,tuic,vless-reality-tcp}
//     (compatibility mapping only; BWH is being retired at expiry,
//     no BWH-specific code paths exist here -- the same agent and
//     the same routes serve any node by parameter)
// A node token (internal-node-auth) may only report its own
// nodeRef, and any channelRef it names must be in its allow-list.
// The legacy global token may report any nodeRef (transition).
//
// Alert delivery is configurable and DEFAULTS TO SENDING NOTHING:
// OPS_ALERT_CHANNEL unset / "none" -> alerts are written to
// platform_ops_alerts with delivery_state='disabled' and no
// external call is made. "email" (Resend, OPS_ALERT_EMAIL_TO +
// OPS_ALERT_EMAIL_FROM + RESEND_API_KEY) and "telegram"
// (OPS_ALERT_TELEGRAM_BOT_TOKEN + OPS_ALERT_TELEGRAM_CHAT_ID) and
// "email+telegram" are implemented but stay off until Yi picks a
// channel and the secrets are configured. A selected-but-
// unconfigured channel records delivery_state='not_configured',
// never a pretend send.

import { createEpochFencedD1Global } from "../epoch-fenced-d1.mjs";
import { WriterAuthorityGlobalRepository, WriterAuthorityGlobalError }
  from "../writer-authority-global.mjs";
import { assertGateMarker, markerGuardSql } from "../business-write-gate.mjs";
import { sha256Hex } from "../digests.mjs";

const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COLLECTOR_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const COUNTER_KINDS = new Set(["nic", "protocol", "chain"]);
const TRAFFIC_CLASSES = new Set(["nic", "protocol", "chain_in", "chain_out"]);
export const COUNTING_MODES = Object.freeze(
  ["tx", "rx", "rx_tx", "max_rx_tx"]);
export const EXPECTED_COLLECTOR_KEYS = Object.freeze(
  ["user:hy2", "user:tuic", "user:vless", "nic"]);
export const DEFAULT_STALL_THRESHOLD_MS = 15 * 60_000;
export const ALERT_RENOTIFY_COOLDOWN_MS = 6 * 60 * 60_000;
export const DEFAULT_NODE_SAMPLE_RETENTION_DAYS = 395; // ~13 months
export const MAX_OBSERVED_AT_FUTURE_MS = 5 * 60_000;

export const NODE_TRAFFIC_NODE_CHANNELS = Object.freeze({
  "node-vultr-jp-01": Object.freeze([
    "channel-vultr-jp-01-hy2",
    "channel-vultr-jp-01-tuic",
    "channel-vultr-jp-01-vless-reality-tcp",
  ]),
  "node-bwh-us-a": Object.freeze([
    "channel-vultr-a-hy2",
    "channel-vultr-a-tuic",
    "channel-vultr-a-vless-reality-tcp",
  ]),
});

function reject(code) { throw Object.assign(new Error(code), { code }); }
function assertRef(value, code = "invalid_ref") {
  if (typeof value !== "string" || !REF.test(value)) reject(code);
  return value;
}
function assertBytes(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    reject("invalid_node_counter");
  }
  return value;
}
function assertIso(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    reject("invalid_observed_at");
  }
  return new Date(value).toISOString();
}

export function channelsForNodeRef(nodeRef) {
  return NODE_TRAFFIC_NODE_CHANNELS[nodeRef] ?? null;
}

// ---- pure counter diff (unit-tested) -------------------------------
// cursor: {rx_bytes, tx_bytes, boot_id, epoch, observed_at} | null
// obs: {cumulativeRxBytes, cumulativeTxBytes, bootId, observedAt}
export function diffNodeCounter(cursor, obs) {
  if (!cursor) {
    return { status: "cursor_initialized", rxDelta: 0, txDelta: 0, epoch: 0 };
  }
  if (Date.parse(obs.observedAt) <= Date.parse(cursor.observed_at)) {
    return {
      status: "stale_observation", rxDelta: 0, txDelta: 0,
      epoch: cursor.epoch,
    };
  }
  const bootChanged = Boolean(obs.bootId) && Boolean(cursor.boot_id)
    && obs.bootId !== cursor.boot_id;
  if (bootChanged
      || obs.cumulativeRxBytes < cursor.rx_bytes
      || obs.cumulativeTxBytes < cursor.tx_bytes) {
    return {
      status: "counter_reset_detected", rxDelta: 0, txDelta: 0,
      epoch: cursor.epoch + 1, gap: true,
    };
  }
  const rxDelta = obs.cumulativeRxBytes - cursor.rx_bytes;
  const txDelta = obs.cumulativeTxBytes - cursor.tx_bytes;
  return {
    status: rxDelta === 0 && txDelta === 0 ? "no_delta" : "calculated",
    rxDelta, txDelta, epoch: cursor.epoch,
  };
}

// ---- pure quota math (unit-tested, BigInt byte sums) ---------------
export function countingBytes(countingMode, rxBytes, txBytes) {
  const rx = BigInt(rxBytes);
  const tx = BigInt(txBytes);
  switch (countingMode) {
    case "tx": return tx;
    case "rx": return rx;
    case "rx_tx": return rx + tx;
    case "max_rx_tx": return rx > tx ? rx : tx;
    default: reject("invalid_counting_mode");
  }
}

function addMonthsUtc(date, months) {
  const out = new Date(Date.UTC(
    date.getUTCFullYear(), date.getUTCMonth() + months, 1,
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(),
    date.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(
    out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return out;
}

// Current quota cycle window [start, end) containing `now`, from a
// cycle anchor + cycle length in months. Null anchor = calendar
// month containing now (documented fallback, Admin shows the
// window so the assumption is visible, never silent).
export function quotaCycleWindow({ cycleAnchorAt, cycleMonths = 1 } = {}, now) {
  const at = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(at.getTime())) reject("invalid_observed_at");
  const months = Number.isSafeInteger(cycleMonths)
    && cycleMonths >= 1 && cycleMonths <= 24 ? cycleMonths : 1;
  let anchor = cycleAnchorAt ? new Date(cycleAnchorAt) : null;
  if (!anchor || !Number.isFinite(anchor.getTime())) {
    anchor = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  }
  // Always derive boundaries from the ORIGINAL anchor day so a
  // 31st anchor does not drift (Jan31 -> Feb28 -> Mar31, not Mar28).
  let k = 0;
  for (let i = 0; i < 600 && addMonthsUtc(anchor, (k + 1) * months) <= at;
      i += 1) k += 1;
  for (let i = 0; i < 600 && addMonthsUtc(anchor, k * months) > at;
      i += 1) k -= 1;
  return {
    cycleStartedAt: addMonthsUtc(anchor, k * months).toISOString(),
    cycleEndedAt: addMonthsUtc(anchor, (k + 1) * months).toISOString(),
  };
}

// Percent used with one decimal, computed on BigInt to avoid float
// drift on multi-TB sums. quotaBytes<=0 -> null (not configured).
export function quotaPercentUsed(usedBytes, quotaBytes) {
  const quota = BigInt(quotaBytes);
  if (quota <= 0n) return null;
  const tenths = (BigInt(usedBytes) * 1000n) / quota;
  return Number(tenths) / 10;
}

// Threshold tiers crossed: warn tiers from config plus 100.
export function crossedQuotaTiers(usedBytes, quotaBytes, warnPct1, warnPct2) {
  const quota = BigInt(quotaBytes);
  if (quota <= 0n) return [];
  const used = BigInt(usedBytes);
  const tiers = [...new Set([warnPct1, warnPct2, 100])]
    .filter((pct) => Number.isSafeInteger(pct) && pct >= 1 && pct <= 100)
    .sort((a, b) => a - b);
  return tiers.filter((pct) => used * 100n >= quota * BigInt(pct));
}

// ---- pure stall / alert dedupe (unit-tested) -----------------------
export function evaluateStall({
  lastSuccessAt, now, thresholdMs = DEFAULT_STALL_THRESHOLD_MS,
} = {}) {
  const at = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!lastSuccessAt || !Number.isFinite(Date.parse(lastSuccessAt))) {
    return { stalled: true, reason: "never_reported", silentMs: null };
  }
  const silentMs = at - Date.parse(lastSuccessAt);
  return {
    stalled: silentMs > thresholdMs,
    reason: silentMs > thresholdMs ? "silent" : "ok",
    silentMs,
  };
}

// Whether a firing alert may notify again: first fire always (when
// a channel is configured), quota tiers once per cycle (the tier is
// in the alert_key, so a sent quota alert never re-notifies), stall
// alerts at most once per cooldown while still firing.
export const ALERT_RETRY_BACKOFF_MS = 30 * 60_000;
export function shouldNotifyAlert(alert, now) {
  if (!alert || alert.state !== "firing") return false;
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  // Failed delivery retries at most every 30 minutes (no 5-minute
  // hammering of the provider while a channel is broken).
  if (alert.delivery_state === "failed" && alert.last_attempt_at
      && atMs - Date.parse(alert.last_attempt_at)
        < ALERT_RETRY_BACKOFF_MS) {
    return false;
  }
  if (!alert.last_notified_at) return true;
  if (alert.kind === "node_quota") return false;
  const at = now instanceof Date ? now.getTime() : Date.parse(now);
  return at - Date.parse(alert.last_notified_at)
    >= ALERT_RENOTIFY_COOLDOWN_MS;
}

export function stallAlertKey(nodeRef, collectorKey) {
  return `stall:${nodeRef}:${collectorKey}`;
}
export function quotaAlertKey(nodeRef, cycleStartedAt, pct) {
  return `quota:${nodeRef}:${cycleStartedAt}:${pct}`;
}

// ---- alert delivery channel (configurable, default off) ------------
export function resolveOpsAlertDelivery(env) {
  const raw = String(env?.OPS_ALERT_CHANNEL ?? "").trim().toLowerCase();
  if (!raw || raw === "none" || raw === "off") {
    return { mode: "none", channels: [], configured: false };
  }
  const wanted = raw.split("+").map((part) => part.trim()).filter(Boolean);
  const channels = [];
  for (const part of wanted) {
    if (part === "email") {
      const to = String(env?.OPS_ALERT_EMAIL_TO ?? "").trim();
      const from = String(env?.OPS_ALERT_EMAIL_FROM ?? "").trim();
      const apiKey = String(env?.RESEND_API_KEY ?? "").trim();
      channels.push({
        kind: "email", to, from, apiKey,
        configured: Boolean(to && from && apiKey),
      });
    } else if (part === "telegram") {
      const botToken = String(env?.OPS_ALERT_TELEGRAM_BOT_TOKEN ?? "").trim();
      const chatId = String(env?.OPS_ALERT_TELEGRAM_CHAT_ID ?? "").trim();
      channels.push({
        kind: "telegram", botToken, chatId,
        configured: Boolean(botToken && chatId),
      });
    } else {
      return { mode: "invalid", channels: [], configured: false };
    }
  }
  return {
    mode: wanted.join("+"), channels,
    configured: channels.length > 0 && channels.every((c) => c.configured),
  };
}

// Yi 2026-12-28: ops alerts in plain Chinese. Node/collector
// display names for known refs; unknown refs fall back to the raw
// identifier so a new node is never mislabeled.
const NODE_DISPLAY_NAMES = Object.freeze({
  "node-vultr-jp-01": "日本东京节点",
});
const COLLECTOR_DISPLAY_NAMES = Object.freeze({
  "user:hy2": "Hysteria2 用户计量",
  "user:tuic": "TUIC 用户计量",
  "user:vless": "VLESS 用户计量",
  nic: "网卡流量",
});
function nodeDisplayName(nodeRef) {
  return NODE_DISPLAY_NAMES[nodeRef] ?? String(nodeRef ?? "未知节点");
}
function collectorDisplayName(collectorKey) {
  return COLLECTOR_DISPLAY_NAMES[collectorKey]
    ?? String(collectorKey ?? "未知采集器");
}
function formatBytesGb(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return `${(bytes / 1e9).toFixed(1)} GB`;
}
export function formatOpsAlertText(alert) {
  const payload = typeof alert.payload_json === "string"
    ? safeJson(alert.payload_json) : (alert.payload ?? {});
  const node = nodeDisplayName(alert.node_ref);
  const resolved = alert.state === "resolved";
  const lines = [];
  if (alert.kind === "collector_stall") {
    const collector = collectorDisplayName(payload.collectorKey);
    const threshold = payload.thresholdMinutes ?? 15;
    if (resolved) {
      lines.push("【飞连运维】计量已恢复");
      lines.push(`${node}的${collector}已恢复正常上报。`);
    } else {
      lines.push("【飞连运维】计量停摆告警");
      lines.push(payload.reason === "never_reported"
        ? `${node}的${collector}从未上报过数据，请检查节点 agent 是否在运行。`
        : `${node}的${collector}已超过 ${threshold} 分钟没有上报，请检查节点 agent 是否在运行。`);
      if (payload.lastSuccessAt) {
        lines.push(`最后一次成功上报：${payload.lastSuccessAt}`);
      }
      if (payload.lastErrorCode) {
        lines.push(`最近一次错误：${String(payload.lastErrorCode).slice(0, 200)}`);
      }
    }
  } else if (alert.kind === "node_quota") {
    const pct = payload.percentUsed ?? payload.tierPct;
    lines.push("【飞连运维】节点流量额度告警");
    lines.push(`${node}本周期流量已用到 ${pct}%` +
      (payload.tierPct >= 100
        ? "，额度已用满，服务商可能暂停该节点，请尽快处理。"
        : "，请留意额度，必要时提前升级或分流。"));
    const used = formatBytesGb(payload.usedBytes);
    const quota = formatBytesGb(payload.quotaBytes);
    if (used && quota) lines.push(`已用 ${used} / 额度 ${quota}。`);
    if (payload.cycleEndedAt) {
      lines.push(`本周期到 ${payload.cycleEndedAt} 结束。`);
    }
  } else {
    lines.push(`【飞连运维】${resolved ? "告警已恢复" : "运维告警"}`);
    lines.push(`${node}出现运维告警（${alert.kind}）。`);
  }
  lines.push(`排查标识：${alert.alert_key}`);
  return lines.join("\n");
}
function alertText(alert) {
  return formatOpsAlertText(alert);
}
function safeJson(text) {
  try { const v = JSON.parse(text); return v && typeof v === "object" ? v : {}; }
  catch { return {}; }
}

// Deliver one alert through the configured channel(s). Never throws
// provider detail; returns a delivery_state for the outbox row.
export async function deliverOpsAlert(env, alert, fetchFn = globalThis.fetch) {
  const delivery = resolveOpsAlertDelivery(env);
  if (delivery.mode === "none") {
    return { deliveryState: "disabled", sent: false, sentChannels: [] };
  }
  if (!delivery.configured) {
    return { deliveryState: "not_configured", sent: false, sentChannels: [] };
  }
  const text = alertText(alert);
  // Channels already delivered for this alert (recorded in the
  // outbox payload) are skipped on retry, so a partial
  // email+telegram success never re-sends the successful leg
  // (Telegram has no idempotency key).
  const alreadySent = new Set(
    safeJson(alert.payload_json ?? "{}").deliveredChannels ?? []);
  const sentChannels = [...alreadySent];
  let sent = 0;
  for (const channel of delivery.channels) {
    if (alreadySent.has(channel.kind)) { sent += 1; continue; }
    try {
      let response;
      if (channel.kind === "email") {
        response = await fetchFn("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            authorization: `Bearer ${channel.apiKey}`,
            "content-type": "application/json",
            "idempotency-key": `ops-alert:${alert.id}:${alert.notify_count ?? 0}`,
          },
          body: JSON.stringify({
            from: channel.from, to: [channel.to],
            subject: text.split("\n")[0],
            text,
          }),
          signal: AbortSignal.timeout(10_000),
        });
      } else {
        response = await fetchFn(
          `https://api.telegram.org/bot${channel.botToken}/sendMessage`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: channel.chatId, text }),
            signal: AbortSignal.timeout(10_000),
          });
      }
      if (response?.ok) { sent += 1; sentChannels.push(channel.kind); }
    } catch { /* counted below as failure */ }
  }
  return sent === delivery.channels.length
    ? { deliveryState: "sent", sent: true, sentChannels }
    : { deliveryState: "failed", sent: false, sentChannels };
}

// ---- DB writes ------------------------------------------------------
async function assertIsolated(db, epoch, gateMode) {
  try { await assertGateMarker(db, gateMode); }
  catch { reject("checkout_isolation_required"); }
  await new WriterAuthorityGlobalRepository(db).assertWritableGlobal(epoch);
}

// Record one node-counters batch: cumulative counters + heartbeats.
// Idempotent per counter (digest) and per heartbeat (upsert keyed
// by node+collector, monotonic last_seen). Returns per-counter
// statuses so the agent log shows initialized/reset/calculated.
export async function recordNodeCountersIsolated({
  db, epoch, gateMode = "synthetic", nodeRef, observedAt, bootId = null,
  agentVersion = null, counters = [], heartbeats = [],
  now = new Date(),
} = {}) {
  await assertIsolated(db, epoch, gateMode);
  assertRef(nodeRef, "invalid_node_ref");
  const observedIso = assertIso(observedAt);
  // M3: a node clock running ahead must not park heartbeats/cursors
  // in the future (that masks real stalls and makes every later
  // honest report stale). Beyond tolerance: reject, record nothing.
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  if (Date.parse(observedIso) > nowMs + MAX_OBSERVED_AT_FUTURE_MS) {
    reject("invalid_observed_at_future");
  }
  if (bootId !== null && bootId !== undefined) assertRef(bootId, "invalid_boot_id");
  if (!Array.isArray(counters) || counters.length > 32) {
    reject("invalid_node_counters");
  }
  if (!Array.isArray(heartbeats) || heartbeats.length > 32) {
    reject("invalid_node_heartbeats");
  }
  const counterKeys = counters.map((c) => `${c?.kind}\0${c?.key}`);
  if (new Set(counterKeys).size !== counterKeys.length) {
    reject("invalid_node_counters_duplicate");
  }
  const heartbeatKeys = heartbeats.map((h) => h?.collectorKey);
  if (new Set(heartbeatKeys).size !== heartbeatKeys.length) {
    reject("invalid_node_heartbeats_duplicate");
  }
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const statements = [];
  const results = [];

  for (const counter of counters) {
    const kind = counter?.kind;
    if (!COUNTER_KINDS.has(kind)) reject("invalid_node_counter_kind");
    const key = assertRef(counter.key, "invalid_node_counter_key");
    const rx = assertBytes(counter.cumulativeRxBytes);
    const tx = assertBytes(counter.cumulativeTxBytes);
    const channelRef = counter.channelRef ?? null;
    if (channelRef !== null) assertRef(channelRef, "invalid_channel_ref");
    const peerNodeRef = counter.peerNodeRef ?? null;
    if (peerNodeRef !== null) assertRef(peerNodeRef, "invalid_peer_node_ref");
    const trafficClass = counter.trafficClass
      ?? (kind === "nic" ? "nic" : kind === "chain" ? "chain_out" : "protocol");
    if (!TRAFFIC_CLASSES.has(trafficClass)) reject("invalid_traffic_class");
    const sourceRef = assertRef(
      counter.sourceRef ?? `node_${kind}_cumulative_v1`, "invalid_source_ref");

    const cursor = await db.prepare(
      `SELECT * FROM platform_node_traffic_cursors
        WHERE node_ref=? AND counter_kind=? AND counter_key=?`)
      .bind(nodeRef, kind, key).first();
    const diff = diffNodeCounter(cursor, {
      cumulativeRxBytes: rx, cumulativeTxBytes: tx,
      bootId: bootId ?? null, observedAt: observedIso,
    });
    results.push({
      kind, key, status: diff.status,
      rxDeltaBytes: diff.rxDelta, txDeltaBytes: diff.txDelta,
      epoch: diff.epoch,
    });
    if (diff.status === "stale_observation") continue;

    if (diff.status === "calculated") {
      const digest = "sha256:" + await sha256Hex(
        [nodeRef, kind, key, diff.epoch, rx, tx].join("\0"));
      const sampleId = "nodesample_" + digest.slice(7, 31);
      const prior = await db.prepare(
        "SELECT id FROM platform_node_traffic_samples WHERE sample_digest=?")
        .bind(digest).first();
      if (prior) {
        results[results.length - 1].status = "already_recorded";
      } else {
        statements.push(s(
          `INSERT INTO platform_node_traffic_samples(id,sample_digest,
             node_ref,counter_kind,counter_key,channel_ref,peer_node_ref,
             traffic_class,interval_started_at,interval_ended_at,
             observed_at,rx_delta_bytes,tx_delta_bytes,source_ref,created_at)
           SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,CASE WHEN ${markerGuardSql(gateMode)}
             AND EXISTS(SELECT 1 FROM platform_node_traffic_cursors
               WHERE node_ref=? AND counter_kind=? AND counter_key=?
                 AND rx_bytes=? AND tx_bytes=? AND epoch=?)
             THEN ? ELSE NULL END,?`,
          sampleId, digest, nodeRef, kind, key, channelRef, peerNodeRef,
          trafficClass, cursor.observed_at, observedIso, observedIso,
          diff.rxDelta, diff.txDelta,
          nodeRef, kind, key, cursor.rx_bytes, cursor.tx_bytes, cursor.epoch,
          sourceRef, at));
      }
    }
    statements.push(s(
      `INSERT INTO platform_node_traffic_cursors(node_ref,counter_kind,
         counter_key,rx_bytes,tx_bytes,boot_id,epoch,observed_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(node_ref,counter_kind,counter_key) DO UPDATE SET
         rx_bytes=excluded.rx_bytes, tx_bytes=excluded.tx_bytes,
         boot_id=excluded.boot_id, epoch=excluded.epoch,
         observed_at=excluded.observed_at, updated_at=excluded.updated_at
       WHERE excluded.observed_at > platform_node_traffic_cursors.observed_at`,
      nodeRef, kind, key, rx, tx, bootId ?? cursor?.boot_id ?? null,
      diff.epoch, observedIso, at));
  }

  for (const heartbeat of heartbeats) {
    const collectorKey = heartbeat?.collectorKey;
    if (typeof collectorKey !== "string"
        || !COLLECTOR_KEY.test(collectorKey)) {
      reject("invalid_collector_key");
    }
    const ok = heartbeat.ok === true;
    const errorCode = ok ? null
      : (typeof heartbeat.errorCode === "string"
        && COLLECTOR_KEY.test(heartbeat.errorCode)
        ? heartbeat.errorCode : "collector_error");
    statements.push(s(
      `INSERT INTO platform_node_collector_heartbeats(node_ref,
         collector_key,last_seen_at,last_success_at,last_error_code,
         agent_version,boot_id,updated_at)
       VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(node_ref,collector_key) DO UPDATE SET
         last_seen_at=excluded.last_seen_at,
         last_success_at=CASE WHEN excluded.last_success_at IS NOT NULL
           THEN excluded.last_success_at
           ELSE platform_node_collector_heartbeats.last_success_at END,
         last_error_code=excluded.last_error_code,
         agent_version=COALESCE(excluded.agent_version,
           platform_node_collector_heartbeats.agent_version),
         boot_id=COALESCE(excluded.boot_id,
           platform_node_collector_heartbeats.boot_id),
         updated_at=excluded.updated_at
       WHERE excluded.last_seen_at
         >= platform_node_collector_heartbeats.last_seen_at`,
      nodeRef, collectorKey, observedIso, ok ? observedIso : null,
      errorCode,
      typeof agentVersion === "string" ? agentVersion.slice(0, 64) : null,
      bootId ?? null, at));
  }

  if (statements.length > 0) {
    try {
      await f.batch(statements);
    } catch (error) {
      if (error instanceof WriterAuthorityGlobalError) throw error;
      if (error?.code) throw error;
      reject("node_metering_not_recorded");
    }
  }
  return { nodeRef, observedAt: observedIso, counters: results,
    heartbeats: heartbeats.length };
}

// ---- evaluation tick ------------------------------------------------
// Stall + quota evaluation over enabled quota rows plus any node
// that has ever heartbeated. Writes/resolves outbox alerts and
// delivers through the configured channel (default: none, rows
// only). Self-throttling is the caller's job (scheduled handler
// runs this at most every 5 minutes); every step here is idempotent
// so overlapping ticks cannot double-fire (partial unique index +
// alert_key dedupe + shouldNotifyAlert).
export async function evaluateNodeTrafficAlertsIsolated({
  db, epoch, gateMode = "synthetic", env = {}, now = new Date(),
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS, fetchFn,
} = {}) {
  await assertIsolated(db, epoch, gateMode);
  const at = now instanceof Date ? now : new Date(now);
  const atIso = at.toISOString();
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);

  // M1 fail-closed: if any of these reads fail, throw and write
  // NOTHING. Treating a failed read as empty would silently
  // resolve firing quota alerts, mass-fire never_reported stalls,
  // or re-notify every tick.
  const quotas = (await db.prepare(
    "SELECT * FROM platform_node_traffic_quotas").all()
    .then((r) => r.results)) ?? [];
  const heartbeats = (await db.prepare(
    "SELECT * FROM platform_node_collector_heartbeats").all()
    .then((r) => r.results)) ?? [];
  const firing = (await db.prepare(
    "SELECT * FROM platform_ops_alerts WHERE state='firing'").all()
    .then((r) => r.results)) ?? [];
  const firingByKey = new Map(firing.map((row) => [row.alert_key, row]));
  const heartbeatByNodeKey = new Map(
    heartbeats.map((row) => [`${row.node_ref}\0${row.collector_key}`, row]));

  // M2 retirement silence: a quota row with stall_enabled=0 marks
  // the node decommissioned -- no stall evaluation, and存量 firing
  // stall alerts resolve on the next tick. Nodes with no quota row
  // that have heartbeated are still evaluated (stall alerting does
  // not wait for quota configuration); silencing one means
  // inserting a stall_enabled=0 row (runbook retirement steps).
  const silenced = new Set(quotas
    .filter((q) => q.stall_enabled === 0).map((q) => q.node_ref));
  const nodeRefs = new Set([
    ...quotas.filter((q) => q.stall_enabled !== 0).map((q) => q.node_ref),
    ...heartbeats.map((h) => h.node_ref),
  ].filter((nodeRef) => !silenced.has(nodeRef)));
  const desired = new Map(); // alert_key -> {kind,nodeRef,payload}

  for (const nodeRef of nodeRefs) {
    for (const collectorKey of EXPECTED_COLLECTOR_KEYS) {
      const row = heartbeatByNodeKey.get(`${nodeRef}\0${collectorKey}`);
      // A collector that has never reported only alerts when the
      // node is quota-enabled (expected to report) or another
      // collector on the same node has reported (partial death).
      const nodeSeen = heartbeats.some((h) => h.node_ref === nodeRef);
      const quotaEnabled = quotas.some(
        (q) => q.node_ref === nodeRef && q.stall_enabled !== 0);
      if (!row && !nodeSeen && !quotaEnabled) continue;
      const verdict = evaluateStall({
        lastSuccessAt: row?.last_success_at ?? null,
        now: at, thresholdMs: stallThresholdMs,
      });
      if (verdict.stalled) {
        desired.set(stallAlertKey(nodeRef, collectorKey), {
          kind: "collector_stall", nodeRef,
          payload: {
            collectorKey, reason: verdict.reason,
            lastSuccessAt: row?.last_success_at ?? null,
            lastErrorCode: row?.last_error_code ?? null,
            thresholdMinutes: Math.round(stallThresholdMs / 60_000),
          },
        });
      }
    }
  }

  for (const quota of quotas) {
    if (quota.enabled !== 1 || !(quota.quota_bytes > 0)) continue;
    const window = quotaCycleWindow({
      cycleAnchorAt: quota.cycle_anchor_at,
      cycleMonths: quota.cycle_months,
    }, at);
    // M5: when interface_name is configured, only that NIC key
    // counts toward quota (interface rename / extra keys must not
    // double-count). Unconfigured = single-key assumption, stated
    // in the runbook; configure it before enabling quota alerts.
    const ifaceFilter = quota.interface_name
      ? " AND counter_key=?" : "";
    const sums = await db.prepare(
      `SELECT CAST(COALESCE(SUM(rx_delta_bytes),0) AS TEXT) AS rx,
              CAST(COALESCE(SUM(tx_delta_bytes),0) AS TEXT) AS tx
         FROM platform_node_traffic_samples
        WHERE node_ref=? AND counter_kind='nic'${ifaceFilter}
          AND observed_at>=? AND observed_at<?`)
      .bind(...(quota.interface_name
        ? [quota.node_ref, quota.interface_name,
          window.cycleStartedAt, window.cycleEndedAt]
        : [quota.node_ref, window.cycleStartedAt, window.cycleEndedAt]))
      .first();
    const used = countingBytes(
      quota.counting_mode, sums?.rx ?? "0", sums?.tx ?? "0");
    for (const pct of crossedQuotaTiers(
      used, quota.quota_bytes, quota.warn_pct_1, quota.warn_pct_2)) {
      desired.set(quotaAlertKey(quota.node_ref, window.cycleStartedAt, pct), {
        kind: "node_quota", nodeRef: quota.node_ref,
        payload: {
          tierPct: pct,
          percentUsed: quotaPercentUsed(used, quota.quota_bytes),
          usedBytes: used.toString(),
          quotaBytes: String(quota.quota_bytes),
          countingMode: quota.counting_mode,
          cycleStartedAt: window.cycleStartedAt,
          cycleEndedAt: window.cycleEndedAt,
        },
      });
    }
  }

  const statements = [];
  const toNotify = [];
  for (const [alertKey, want] of desired) {
    const existing = firingByKey.get(alertKey);
    if (!existing) {
      const id = "opsalert_" + (await sha256Hex(
        `${alertKey}\0${atIso}`)).slice(0, 24);
      const row = {
        id, alert_key: alertKey, kind: want.kind, node_ref: want.nodeRef,
        state: "firing", first_fired_at: atIso, last_notified_at: null,
        notify_count: 0, delivery_state: "pending",
        payload_json: JSON.stringify(want.payload),
      };
      statements.push(s(
        `INSERT INTO platform_ops_alerts(id,alert_key,kind,node_ref,state,
           first_fired_at,last_notified_at,notify_count,resolved_at,
           delivery_state,payload_json)
         VALUES(?,?,?,?,?,?,?,?,NULL,?,?)
         ON CONFLICT(alert_key) WHERE state='firing' DO NOTHING`,
        row.id, row.alert_key, row.kind, row.node_ref, row.state,
        row.first_fired_at, null, 0, row.delivery_state, row.payload_json));
      toNotify.push(row);
    } else if (shouldNotifyAlert(existing, at)) {
      toNotify.push(existing);
    }
  }
  const resolvedKeys = [];
  for (const row of firing) {
    if (desired.has(row.alert_key)) continue;
    // Quota alerts for a past cycle resolve silently at cycle end;
    // stall alerts resolve when the collector reports again.
    resolvedKeys.push(row.alert_key);
    statements.push(s(
      `UPDATE platform_ops_alerts SET state='resolved', resolved_at=?
        WHERE id=? AND state='firing'`, atIso, row.id));
  }
  if (statements.length > 0) await f.batch(statements);

  let notified = 0;
  for (const row of toNotify) {
    const result = await deliverOpsAlert(env, row, fetchFn);
    const payload = safeJson(row.payload_json);
    payload.deliveredChannels = result.sentChannels ?? [];
    await f.batch([s(
      `UPDATE platform_ops_alerts SET delivery_state=?,
         last_attempt_at=?,
         last_notified_at=CASE WHEN ? THEN ? ELSE last_notified_at END,
         notify_count=notify_count + ?, payload_json=?
       WHERE alert_key=? AND state='firing'`,
      result.deliveryState, atIso, result.sent ? 1 : 0, atIso,
      result.sent ? 1 : 0, JSON.stringify(payload), row.alert_key)]);
    if (result.sent) notified += 1;
  }
  // N2: stall recovery notification (quota cycle rollover stays
  // silent). Default channel none = deliverOpsAlert no-ops, so
  // this sends nothing until Yi picks a channel.
  for (const row of firing) {
    if (desired.has(row.alert_key) || row.kind !== "collector_stall") {
      continue;
    }
    const result = await deliverOpsAlert(env, {
      ...row, state: "resolved",
      payload_json: JSON.stringify({
        ...safeJson(row.payload_json), deliveredChannels: [],
      }),
    }, fetchFn);
    if (result.sent) {
      notified += 1;
      await f.batch([s(
        `UPDATE platform_ops_alerts SET last_attempt_at=?,
           last_notified_at=?, notify_count=notify_count+1
         WHERE id=? AND state='resolved'`, atIso, atIso, row.id)]);
    }
  }
  return {
    evaluatedAt: atIso, nodes: [...nodeRefs],
    firing: [...desired.keys()], resolved: resolvedKeys, notified,
    deliveryMode: resolveOpsAlertDelivery(env).mode,
  };
}

export function parseNodeSampleRetentionDays(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_NODE_SAMPLE_RETENTION_DAYS;
  }
  const days = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(days) || days < 30 || days > 3650) {
    reject("invalid_node_retention_days");
  }
  return days;
}

export async function pruneNodeTrafficSamplesIsolated({
  db, epoch, gateMode = "synthetic", retentionDays, now = new Date(),
} = {}) {
  await assertIsolated(db, epoch, gateMode);
  const days = parseNodeSampleRetentionDays(retentionDays);
  const at = now instanceof Date ? now : new Date(now);
  const cutoff = new Date(at.getTime() - days * 86_400_000).toISOString();
  const f = createEpochFencedD1Global(db, epoch);
  const results = await f.batch([f.prepare(
    `DELETE FROM platform_node_traffic_samples
      WHERE observed_at < ? AND ${markerGuardSql(gateMode)}`).bind(cutoff)]);
  const deleted = results?.[0]?.meta?.changes ?? results?.[0]?.changes ?? 0;
  return { retentionDays: days, cutoff, deleted };
}

// ---- Admin data layer ----------------------------------------------
// Per-node usage/quota/heartbeat/alert projection. Byte sums leave
// as TEXT (64-bit safe). Nodes come from quota rows UNION heartbeat
// nodes UNION cursor nodes, so a reporting node is visible before
// its quota is configured (quota=null, state='not_configured').
export async function nodeTrafficAdminProjection(
  db, { now = new Date(), env = {} } = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const quotas = (await db.prepare(
    "SELECT * FROM platform_node_traffic_quotas ORDER BY node_ref").all()
    .then((r) => r.results)) ?? [];
  const heartbeats = (await db.prepare(
    `SELECT * FROM platform_node_collector_heartbeats
      ORDER BY node_ref, collector_key`).all()
    .then((r) => r.results)) ?? [];
  const cursors = (await db.prepare(
    `SELECT * FROM platform_node_traffic_cursors
      ORDER BY node_ref, counter_kind, counter_key`).all()
    .then((r) => r.results)) ?? [];
  const alerts = (await db.prepare(
    `SELECT id,alert_key,kind,node_ref,state,first_fired_at,
            last_notified_at,notify_count,delivery_state,payload_json
       FROM platform_ops_alerts WHERE state='firing'
      ORDER BY first_fired_at`).all()
    .then((r) => r.results)) ?? [];

  const quotaByNode = new Map(quotas.map((q) => [q.node_ref, q]));
  const nodeRefs = [...new Set([
    ...quotas.map((q) => q.node_ref),
    ...heartbeats.map((h) => h.node_ref),
    ...cursors.map((c) => c.node_ref),
    ...Object.keys(NODE_TRAFFIC_NODE_CHANNELS),
  ])].sort();

  const nodes = [];
  for (const nodeRef of nodeRefs) {
    const quota = quotaByNode.get(nodeRef) ?? null;
    const window = quotaCycleWindow({
      cycleAnchorAt: quota?.cycle_anchor_at ?? null,
      cycleMonths: quota?.cycle_months ?? 1,
    }, at);
    const ifaceFilter = quota?.interface_name
      ? " AND counter_key=?" : "";
    const sums = await db.prepare(
      `SELECT COUNT(*) AS sample_count,
              CAST(COALESCE(SUM(rx_delta_bytes),0) AS TEXT) AS rx,
              CAST(COALESCE(SUM(tx_delta_bytes),0) AS TEXT) AS tx,
              MIN(observed_at) AS earliest_observed_at,
              MAX(observed_at) AS latest_observed_at
         FROM platform_node_traffic_samples
        WHERE node_ref=? AND counter_kind='nic'${ifaceFilter}
          AND observed_at>=? AND observed_at<?`)
      .bind(...(quota?.interface_name
        ? [nodeRef, quota.interface_name,
          window.cycleStartedAt, window.cycleEndedAt]
        : [nodeRef, window.cycleStartedAt, window.cycleEndedAt]))
      .first();
    const countingMode = quota?.counting_mode ?? "tx";
    const used = countingBytes(countingMode, sums?.rx ?? "0", sums?.tx ?? "0");
    const nodeHeartbeats = EXPECTED_COLLECTOR_KEYS.map((collectorKey) => {
      const row = heartbeats.find(
        (h) => h.node_ref === nodeRef && h.collector_key === collectorKey);
      const verdict = evaluateStall({
        lastSuccessAt: row?.last_success_at ?? null, now: at,
      });
      return {
        collectorKey,
        state: !row ? "never_reported"
          : verdict.stalled ? "stalled" : "ok",
        lastSeenAt: row?.last_seen_at ?? null,
        lastSuccessAt: row?.last_success_at ?? null,
        lastErrorCode: row?.last_error_code ?? null,
        agentVersion: row?.agent_version ?? null,
      };
    });
    const nodeHeartbeatRows = heartbeats.filter(
      (h) => h.node_ref === nodeRef && h.agent_version);
    nodes.push({
      nodeRef,
      // Current agent version as last reported by heartbeat
      // (phase-1 version visibility; versioned rollout is phase 2,
      // see ops/node-metering/README.md).
      agentVersion: nodeHeartbeatRows.length > 0
        ? nodeHeartbeatRows.reduce((latest, row) =>
          row.last_seen_at > latest.last_seen_at ? row : latest)
          .agent_version
        : null,
      channels: channelsForNodeRef(nodeRef) ?? [],
      quota: quota ? {
        providerRef: quota.provider_ref ?? null,
        quotaBytes: String(quota.quota_bytes),
        countingMode: quota.counting_mode,
        cycleAnchorAt: quota.cycle_anchor_at ?? null,
        cycleMonths: quota.cycle_months,
        interfaceName: quota.interface_name ?? null,
        warnPct1: quota.warn_pct_1,
        warnPct2: quota.warn_pct_2,
        enabled: quota.enabled === 1,
        stallEnabled: quota.stall_enabled !== 0,
        updatedAt: quota.updated_at,
        updatedBy: quota.updated_by ?? null,
      } : null,
      cycle: window,
      usage: {
        state: !quota ? "not_configured"
          : (sums?.sample_count ?? 0) === 0 ? "not_collected" : "measured",
        sampleCount: sums?.sample_count ?? 0,
        nicRxBytes: sums?.rx ?? "0",
        nicTxBytes: sums?.tx ?? "0",
        countedBytes: used.toString(),
        countingMode,
        percentUsed: quota
          ? quotaPercentUsed(used, quota.quota_bytes) : null,
        remainingBytes: quota && quota.quota_bytes > 0
          ? (BigInt(quota.quota_bytes) > used
            ? (BigInt(quota.quota_bytes) - used).toString() : "0")
          : null,
        latestObservedAt: sums?.latest_observed_at ?? null,
        // N7: collection starting mid-cycle undercounts the cycle;
        // flag it instead of presenting a partial sum as complete.
        partialCycle: (sums?.sample_count ?? 0) > 0
          && Date.parse(sums.earliest_observed_at)
            > Date.parse(window.cycleStartedAt) + 86_400_000,
      },
      heartbeats: nodeHeartbeats,
      cursors: cursors.filter((c) => c.node_ref === nodeRef).map((c) => ({
        counterKind: c.counter_kind, counterKey: c.counter_key,
        rxBytes: String(c.rx_bytes), txBytes: String(c.tx_bytes),
        epoch: c.epoch, observedAt: c.observed_at,
      })),
      firingAlerts: alerts.filter((a) => a.node_ref === nodeRef).map((a) => ({
        id: a.id, alertKey: a.alert_key, kind: a.kind,
        firstFiredAt: a.first_fired_at,
        lastNotifiedAt: a.last_notified_at,
        notifyCount: a.notify_count,
        deliveryState: a.delivery_state,
        payload: safeJson(a.payload_json),
      })),
    });
  }
  return {
    schemaVersion: "admin-node-traffic/v1",
    generatedAt: at.toISOString(),
    alertDeliveryMode: resolveOpsAlertDelivery(env).mode,
    nodes,
  };
}
