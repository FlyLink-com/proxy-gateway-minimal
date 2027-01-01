// Ops alert core (alarm system phase 1, 2026-12-29).
//
// Single lifecycle engine over platform_ops_alerts (0040 shape):
//   firing -> acked (human confirmed, re-notification stops, the
//   alert stays open) -> resolved (signal recovered, recovery
//   notice with duration/impact).
// Dedupe is the partial unique index on alert_key for open rows;
// the same fault notifies once, then P0 re-notifies every 15 min
// and P1 every 60 min while unacked. P2 never sends immediately
// (daily digest, see ops-alert-evaluators.mjs); P3 is record-only.
// After resolution a 30-minute cooldown turns recurrences into P3
// records; the third recurrence inside the cooldown restores the
// original severity and notifies (anti-flap without hiding a
// genuinely flapping fault).
//
// Ack escalation (2026-12-31): an ack records what it covered
// (payload.ack: severity + channels/scope). If a confirmed fault
// expands in scope or rises in severity (acked single-channel
// P1 -> dual-channel P0), the old confirmation does NOT suppress
// it: the alert returns to firing and re-notifies once,
// bypassing the ack and the ordinary cooldown. Downgrades and
// same-fault continuation keep the confirmation and its history
// (payload.ackHistory). Notification sending is atomically
// claimed (notify_claim, migration 0049; last_attempt_at CAS
// pre-0049): only the claim winner sends, so concurrent
// reconciles cannot double-send.
//
// Ownership rule (the known P2 this fixes): an evaluator only ever
// resolves alerts of the kinds it owns. reconcileOpsAlerts takes
// ownedKinds explicitly and never touches other kinds -- the
// metering evaluator used to resolve node_degraded rows it knew
// nothing about.
//
// DEPLOY ORDER (hard): bookmark + apply migration 0040 -> deploy
// Worker -> open OPS_ALERTS_WRITE_PRODUCTION_ENABLED. Code below
// degrades gracefully if 0040 columns are missing (legacy-shape
// writes / skipped alert writes), so a reversed order cannot break
// node degraded flips or the Admin node page -- but phase-1 alert
// features stay inert until 0040 lands.
//
// Delivery reuses the existing channel config: OPS_ALERT_CHANNEL
// unset/"none" = outbox rows only, nothing sent (delivery_state
// 'disabled'); selected-but-unconfigured = 'not_configured', never
// a pretend send. A configured channel that fails is retried 3
// times within the tick; still failing escalates the alert to P0
// and flags payload.deliveryFailed so the Admin banner can show
// 「告警送达失败」. Email stays implemented for compatibility; the
// phase-1 primary channel is Telegram plain Chinese.

import { log } from "./structured-log.mjs";

export const OPS_ALERT_KINDS = Object.freeze([
  "collector_stall",
  "node_quota",
  "node_degraded",
  "payment_gateway",
  "payment_probe",
  "payment_circuit",
  "certificate_expiry",
  "certificate_collection",
  "evaluator_stall",
  "node_rate_policy",
  "metering_sample_stale",
  "metering_gap",
  "metering_reconciliation",
]);
const KIND_SET = new Set(OPS_ALERT_KINDS);
export const OPS_ALERT_SEVERITIES = Object.freeze(["P0", "P1", "P2", "P3"]);
const SEVERITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };
export const RENOTIFY_MS = Object.freeze({
  P0: 15 * 60_000, P1: 60 * 60_000, P2: null, P3: null,
});
export const COOLDOWN_MS = 30 * 60_000;
export const DELIVERY_MAX_ATTEMPTS = 3;

// ---- silent observe mode (A batch, 2026-12-31) -------------------
// New rules / new collectors start in observe mode: alerts are
// recorded and visible in Admin (payload.observe=true,
// delivery_state 'disabled') but nothing is sent -- no first
// notification, no re-notify, no escalation notice, no recovery
// notice, no P2 digest line, and no fake delivery-failure
// record. Observe is per kind, resolved from
// OPS_ALERT_OBSERVE_KINDS (comma separated; "none" or "" =
// observe nothing, i.e. fully live). Unset defaults to the
// certificate kinds, whose data source is new in this batch.
// Observation period: at least 7 days, and going live is a
// deliberate config change after review (coverage complete,
// fault-injection fire/recover as expected, zero outbound
// during observation) -- never automatic on a timer.
//
// Lifecycle definitions (distinct on purpose):
//   * ack (确认): a human confirms a KNOWN severity+scope;
//     re-notify stops, the alert stays open, and any severity
//     rise or scope expansion breaks the ack and re-notifies
//     once (ackCoversDesired / ack escalation below).
//   * observe (静默观察): system-level, per kind, before a rule
//     is trusted; records everything, sends nothing. An ack on
//     an observed alert is recorded but changes no delivery
//     (there is none to stop).
//   * recovery (恢复): only fresh valid evidence that the fault
//     cleared resolves an alert. Missing/stale data, a disabled
//     collector, or leaving observe mode never fabricates a
//     recovery; evaluators must not reconcile on empty guesses.
//   * re-notify (重发): P0 every 15 min, P1 every 60 min while
//     firing and unacked; P2 via the Beijing 09:00 daily digest;
//     P3 record-only. Observed alerts are excluded from all of
//     these until they go live, then the first formal
//     notification fires on the next tick (last_notified_at is
//     still null).
export const DEFAULT_OBSERVE_KINDS = Object.freeze([
  "certificate_expiry", "certificate_collection",
  // Batch 0 (2027-01-01): the circuit breaker ACTION is live
  // from deploy, but its alert delivery starts in silent
  // observe >= 7 days like every new kind. If production sets
  // OPS_ALERT_OBSERVE_KINDS explicitly, payment_circuit must
  // be added there for the observation to hold.
  "payment_circuit",
]);
export function resolveObserveKinds(env = {}) {
  const raw = env?.OPS_ALERT_OBSERVE_KINDS;
  if (raw == null) return new Set(DEFAULT_OBSERVE_KINDS);
  const text = String(raw).trim().toLowerCase();
  if (text === "" || text === "none") return new Set();
  return new Set(text.split(",").map((part) => part.trim())
    .filter((part) => KIND_SET.has(part)));
}
export function isObservedAlert(alert) {
  return safeJson(alert?.payload_json ?? alert?.payload ?? {})
    .observe === true;
}

export function isOpsAlertKind(kind) { return KIND_SET.has(kind); }
export function isSeverity(value) { return value in SEVERITY_RANK; }
export function higherSeverity(a, b) {
  return SEVERITY_RANK[a] <= SEVERITY_RANK[b] ? a : b;
}

function safeJson(text) {
  try {
    const v = typeof text === "string" ? JSON.parse(text) : text;
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
export { safeJson as parseAlertPayload };

// 0040 column presence, cached only when positive (a later
// migration in the same isolate is picked up on the next check).
const phase1ColumnsCache = new WeakMap();
export async function hasOpsAlertPhase1Columns(db) {
  if (!db || typeof db.prepare !== "function") return false;
  if (phase1ColumnsCache.get(db) === true) return true;
  try {
    // pragma_table_info as a plain SELECT so the epoch-fenced
    // adapter (SELECT-only reads) accepts it.
    const { results } = await db.prepare(
      "SELECT name FROM pragma_table_info('platform_ops_alerts')").all();
    const names = new Set((results ?? []).map((row) => row.name));
    const ok = names.has("severity") && names.has("subject_ref")
      && names.has("acked_by");
    if (ok) phase1ColumnsCache.set(db, true);
    return ok;
  } catch { return false; }
}

// 0049 notify_claim column presence, cached only when positive.
const notifyClaimCache = new WeakMap();
export async function hasNotifyClaimColumn(db) {
  if (!db || typeof db.prepare !== "function") return false;
  if (notifyClaimCache.get(db) === true) return true;
  try {
    const { results } = await db.prepare(
      "SELECT name FROM pragma_table_info('platform_ops_alerts')").all();
    const ok = (results ?? []).some((row) => row.name === "notify_claim");
    if (ok) notifyClaimCache.set(db, true);
    return ok;
  } catch { return false; }
}

function ackCoverageOf(row, payload) {
  const channels = Array.isArray(payload?.ack?.channels)
    ? payload.ack.channels
    : Array.isArray(payload?.channels) ? payload.channels : null;
  return {
    severity: payload?.ack?.severity ?? row?.severity ?? null,
    channels,
    scope: payload?.ack?.scope ?? payload?.scope ?? null,
  };
}
// Does an ack coverage cover a desired alert? Legacy acks with
// no recorded coverage cover their own alert (same key/shape);
// severity rise or channel-scope expansion is an escalation.
export function ackCoversDesired(coverage, want) {
  if (!coverage?.severity) return false;
  if (SEVERITY_RANK[want.severity] < SEVERITY_RANK[coverage.severity]) {
    return false;
  }
  const wantChannels = Array.isArray(want.payload?.channels)
    ? want.payload.channels : null;
  if (wantChannels && coverage.channels
      && wantChannels.some((c) => !coverage.channels.includes(c))) {
    return false;
  }
  return true;
}

// ---- delivery channel config (existing OPS_ALERT_* env) ------------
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

// Send one text through the configured channel(s), retrying the
// whole round up to DELIVERY_MAX_ATTEMPTS times and skipping legs
// already delivered in this round (Telegram has no idempotency
// key, so a partial email+telegram success must not re-send the
// successful leg). Never throws provider detail.
export async function deliverOpsAlertText(env, text, {
  fetchFn = globalThis.fetch, idempotencyKey = null,
  alreadySentChannels = [],
} = {}) {
  const delivery = resolveOpsAlertDelivery(env);
  if (delivery.mode === "none") {
    return { deliveryState: "disabled", sent: false, sentChannels: [], attempts: 0 };
  }
  if (!delivery.configured) {
    return { deliveryState: "not_configured", sent: false, sentChannels: [], attempts: 0 };
  }
  const sentChannels = [...new Set(alreadySentChannels)];
  let attempts = 0;
  while (attempts < DELIVERY_MAX_ATTEMPTS) {
    attempts += 1;
    for (const channel of delivery.channels) {
      if (sentChannels.includes(channel.kind)) continue;
      try {
        let response;
        if (channel.kind === "email") {
          response = await fetchFn("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              authorization: `Bearer ${channel.apiKey}`,
              "content-type": "application/json",
              ...(idempotencyKey
                ? { "idempotency-key": idempotencyKey } : {}),
            },
            body: JSON.stringify({
              from: channel.from, to: [channel.to],
              subject: text.split("\n")[0], text,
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
        if (response?.ok) sentChannels.push(channel.kind);
      } catch { /* counted as a failed attempt below */ }
    }
    if (sentChannels.length === delivery.channels.length) {
      return { deliveryState: "sent", sent: true, sentChannels, attempts };
    }
  }
  return { deliveryState: "failed", sent: false, sentChannels, attempts };
}

// ---- plain-Chinese message format (定版 2026-12-28) ------------------
// 「【P1 支付】微信渠道 15 分钟 4 笔出码失败（上游 502），支付宝正常。
//   开始 09:16。Admin 查看：链接」
// Recovery uses the same shape plus duration/impact. The alert_key
// stays as the locating identifier.
const NODE_DISPLAY_NAMES = Object.freeze({
  "node-vultr-jp-01": "日本东京节点",
});
const COLLECTOR_DISPLAY_NAMES = Object.freeze({
  "user:hy2": "Hysteria2 用户计量",
  "user:tuic": "TUIC 用户计量",
  "user:vless": "VLESS 用户计量",
  nic: "网卡流量",
});
const KIND_LABELS = Object.freeze({
  collector_stall: "计量",
  node_quota: "节点额度",
  node_degraded: "节点",
  payment_gateway: "支付",
  payment_probe: "支付探针",
  payment_circuit: "支付熔断",
  certificate_expiry: "证书",
  certificate_collection: "证书采集",
  evaluator_stall: "告警系统",
  node_rate_policy: "节点配速",
  metering_sample_stale: "计量",
  metering_gap: "计量",
  metering_reconciliation: "计量对账",
});
const CHANNEL_LABELS = Object.freeze({
  wechat_pay: "微信", alipay: "支付宝",
});

export function nodeDisplayName(nodeRef) {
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
// Beijing wall-clock HH:MM for message text (Yi reads these on his
// phone; stored timestamps stay UTC ISO).
export function beijingTime(iso) {
  const ms = Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + 8 * 3600_000).toISOString().slice(11, 16);
}
export function durationText(fromIso, toIso) {
  const ms = Date.parse(toIso ?? "") - Date.parse(fromIso ?? "");
  if (!Number.isFinite(ms) || ms < 0) return null;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 1)} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
}

export function formatOpsAlertText(alert, env = {}) {
  const payload = safeJson(alert.payload_json ?? alert.payload ?? {});
  const severity = isSeverity(alert.severity) ? alert.severity : "P1";
  const label = KIND_LABELS[alert.kind] ?? "运维";
  const resolved = alert.state === "resolved";
  const node = nodeDisplayName(alert.node_ref ?? alert.subject_ref);
  const lines = [];
  if (alert.kind === "payment_gateway") {
    const channels = Array.isArray(payload.channels)
      ? payload.channels : [payload.channel].filter(Boolean);
    const names = channels.map((c) => CHANNEL_LABELS[c] ?? c).join("和");
    if (resolved) {
      lines.push(`【${severity} 支付】${names}渠道出码已恢复。`);
    } else if (channels.length > 1) {
      lines.push(`【${severity} 支付】微信和支付宝双渠道出码都失败，`
        + `15 分钟共 ${payload.windowFailures ?? "?"} 笔失败`
        + `${payload.failureShapeText ? `（${payload.failureShapeText}）` : ""}，`
        + "充值入口暂时不可用，请尽快处理。");
    } else {
      const other = channels[0] === "wechat_pay" ? "支付宝" : "微信";
      const otherState = payload.otherChannelState === "failing"
        ? "也异常" : "正常";
      lines.push(`【${severity} 支付】${names}渠道 15 分钟 `
        + `${payload.windowFailures ?? "?"} 笔出码失败`
        + `${payload.failureShapeText ? `（${payload.failureShapeText}）` : ""}，`
        + `${other}${otherState}。`);
    }
    if (payload.affectedOrders) {
      lines.push(`受影响订单 ${payload.affectedOrders} 笔。`);
    }
  } else if (alert.kind === "payment_probe") {
    // Backend entry-creation probe (no real order involved):
    // say so plainly so it is never read as user impact proof.
    const channels = Array.isArray(payload.channels)
      ? payload.channels : [];
    const names = channels.map((c) => CHANNEL_LABELS[c] ?? c).join("和");
    if (resolved) {
      lines.push(`【${severity} 支付探针】${names}渠道探针出码已恢复。`);
    } else {
      const fails = channels
        .map((c) => payload.perChannel?.[c]?.consecutiveFailures)
        .filter((n) => Number.isFinite(n));
      lines.push(`【${severity} 支付探针】${names}渠道后端探针`
        + `连续 ${fails.length ? Math.max(...fails) : "?"} 次出码失败`
        + `${payload.failureShapeText ? `（${payload.failureShapeText}）` : ""}，`
        + "真实用户充值可能受影响，请尽快处理。");
      lines.push("探针只出码不付款，不产生真实订单。");
    }
  } else if (alert.kind === "payment_circuit") {
    // User-side circuit breaker state (batch 0): the channel
    // has been removed from the recharge catalog and order
    // creation refuses it; it reopens only on 2 consecutive
    // new probe successes. Distinct from the fault alerts
    // (payment_probe / payment_gateway) that triggered it.
    const channels = Array.isArray(payload.channels)
      ? payload.channels : [];
    const names = channels.map((c) => CHANNEL_LABELS[c] ?? c).join("和");
    if (resolved) {
      lines.push(`【${severity} 支付熔断】${names}渠道熔断已解除，`
        + "充值入口已恢复开放。");
    } else if (channels.length > 1) {
      lines.push(`【${severity} 支付熔断】微信和支付宝双渠道均已熔断，`
        + "用户充值入口暂时不可用，恢复后自动解除。");
    } else {
      const other = channels[0] === "wechat_pay" ? "支付宝" : "微信";
      lines.push(`【${severity} 支付熔断】${names}渠道已熔断，`
        + `用户侧暂时不可用（可改用${other}），恢复后自动解除。`);
    }
  } else if (alert.kind === "collector_stall") {
    const collector = collectorDisplayName(payload.collectorKey);
    const threshold = payload.thresholdMinutes ?? 15;
    if (resolved) {
      lines.push(`【${severity} 计量】${node}的${collector}已恢复正常上报。`);
    } else {
      lines.push(`【${severity} 计量】${node}的${collector}`
        + (payload.reason === "never_reported"
          ? "从未上报过数据，请检查节点 agent 是否在运行。"
          : `已超过 ${threshold} 分钟没有上报，请检查节点 agent 是否在运行。`));
      if (payload.lastSuccessAt) {
        lines.push(`最后一次成功上报：${payload.lastSuccessAt}`);
      }
      if (payload.lastErrorCode) {
        lines.push(`最近一次错误：${String(payload.lastErrorCode).slice(0, 200)}`);
      }
    }
  } else if (alert.kind === "node_degraded") {
    if (resolved) {
      lines.push(`【${severity} 节点】${node}心跳已恢复，重新可用。`);
    } else {
      lines.push(`【${severity} 节点】${node}超过 `
        + `${payload.staleThresholdMinutes ?? 15} 分钟没有心跳，`
        + "已从订阅中摘除，请检查节点是否在线。");
      if (payload.heartbeatAt) {
        lines.push(`最后一次心跳：${payload.heartbeatAt}`);
      }
    }
  } else if (alert.kind === "node_quota") {
    const pct = payload.percentUsed ?? payload.tierPct;
    lines.push(`【${severity} 节点额度】${node}本周期流量已用到 ${pct}%`
      + (payload.tierPct >= 100
        ? "，额度已用满，服务商可能暂停该节点，请尽快处理。"
        : "，请留意额度，必要时提前升级或分流。"));
    const used = formatBytesGb(payload.usedBytes);
    const quota = formatBytesGb(payload.quotaBytes);
    if (used && quota) lines.push(`已用 ${used} / 额度 ${quota}。`);
    if (payload.cycleEndedAt) {
      lines.push(`本周期到 ${payload.cycleEndedAt} 结束。`);
    }
  } else if (alert.kind === "metering_sample_stale") {
    if (payload.scope === "node") {
      lines.push(resolved
        ? `【${severity} 计量】${node}用户账样本已恢复写入。`
        : `【${severity} 计量】${node}采集器还活着、节点有流量，`
          + `但各协议用户账样本均已超过 ${payload.thresholdMinutes ?? 30} 分钟`
          + "没有写入，这段用量可能没记上，请检查计量写入。");
    } else {
      const collector = collectorDisplayName(payload.collectorKey);
      lines.push(resolved
        ? `【${severity} 计量】${node}的${collector}样本已恢复写入。`
        : `【${severity} 计量】${node}的${collector}采集器还活着、节点有流量，`
          + `但用户账样本已超过 ${payload.thresholdMinutes ?? 30} 分钟没有写入，`
          + "这段用量可能没记上，请检查计量写入。");
    }
    if (!resolved && payload.lastSampleAt) {
      lines.push(`最后一条样本：${payload.lastSampleAt}`);
    }
  } else if (alert.kind === "metering_gap") {
    // One aggregated alert per collector per day: a restart
    // resets every credential at once, so name the affected
    // credential count and the waived estimate instead of
    // reading as N separate stalls.
    const waivedBytes = payload.waivedUploadBytes != null
        || payload.waivedDownloadBytes != null
      ? Number(payload.waivedUploadBytes ?? 0)
        + Number(payload.waivedDownloadBytes ?? 0)
      : null;
    const waivedText = waivedBytes != null
      ? `豁免流量估算约 ${waivedBytes < 100_000_000
        ? `${(waivedBytes / 1e6).toFixed(1)} MB`
        : formatBytesGb(waivedBytes)}`
        + `${payload.waivedUnknownEvents
          ? `（另有 ${payload.waivedUnknownEvents} 次无法估算）` : ""}，`
      : "豁免流量无法估算（已标 unknown），";
    lines.push(`【${severity} 计量】${node}的`
      + `${collectorDisplayName(`user:${payload.protocol ?? ""}`)}`
      + `出现计量空窗 ${payload.events ?? "?"} 次`
      + `${payload.affectedCredentials
        ? `，涉及 ${payload.affectedCredentials} 个用户凭据` : ""}`
      + `${payload.maxGapMinutes ? `，最长约 ${payload.maxGapMinutes} 分钟` : ""}`
      + `，${waivedText}空窗流量已豁免不补扣，记录在计量空窗事件表。`);
  } else if (alert.kind === "metering_reconciliation"
      && payload.multiplier) {
    lines.push(`【${severity} 成本倍率】${node} ${payload.beijingDay ?? ""} `
      + `观测倍率 ${payload.costMultiplierObserved?.toFixed?.(3) ?? "?"}`
      + `偏离恒定锚 ${payload.costMultiplierTarget ?? 1.2} 进入红档，`
      + `控制倍率 ${payload.costMultiplierControl?.toFixed?.(3) ?? "?"}，`
      + "请核对计量、非代理流量或协议结构（仅内部成本统计，不影响用户扣额）。");
  } else if (alert.kind === "metering_reconciliation") {
    const ratioPct = payload.ratio != null
      ? `${Math.round(payload.ratio * 100)}%` : "?";
    lines.push(`【${severity} 计量对账】${node} ${payload.beijingDay ?? ""} `
      + `用户账与网卡账比例异常（用户账约占网卡进出口 ${ratioPct}，`
      + "正常约一半），请核对计量是否漏记。");
  } else if (alert.kind === "certificate_expiry") {
    lines.push(resolved
      ? `【${severity} 证书】${alert.subject_ref ?? node}证书已更新。`
      : payload.expired || (payload.daysLeft ?? 1) <= 0
        ? `【${severity} 证书】${alert.subject_ref ?? node}证书已到期，`
          + "请立即续期。"
        : `【${severity} 证书】${alert.subject_ref ?? node}证书还有 `
          + `${payload.daysLeft ?? "?"} 天到期，请安排续期。`);
  } else if (alert.kind === "certificate_collection") {
    const parts = [];
    if (payload.missing?.length) {
      parts.push(`缺失 ${payload.missing.join("、")}`);
    }
    if (payload.stale?.length) {
      parts.push(`数据过期 ${payload.stale.join("、")}`);
    }
    if (payload.failing?.length) {
      parts.push(`连续采集失败 ${payload.failing.join("、")}`);
    }
    lines.push(resolved
      ? "【" + severity + " 证书采集】证书采集已恢复全量覆盖。"
      : `【${severity} 证书采集】证书到期采集不完整`
        + `${parts.length ? `（${parts.join("；")}）` : ""}，`
        + "证书灯显示未知，请检查外部证书探针。");
  } else if (alert.kind === "evaluator_stall") {
    lines.push(resolved
      ? `【${severity} 告警系统】告警评估器曾停摆，现已恢复评估。`
      : `【${severity} 告警系统】告警评估器超过 15 分钟没有运行，`
        + "期间的故障可能没有及时告警，请检查 Worker 定时任务。");
    if (payload.gapMinutes) {
      lines.push(`停摆约 ${payload.gapMinutes} 分钟。`);
    }
  } else {
    lines.push(`【${severity} ${label}】${node}`
      + (resolved ? "告警已恢复。" : "出现运维告警。"));
  }
  const started = beijingTime(alert.first_fired_at);
  if (started && !resolved) lines.push(`开始 ${started}（北京时间）。`);
  if (resolved) {
    const duration = durationText(alert.first_fired_at, alert.resolved_at);
    if (duration) lines.push(`持续 ${duration}。`);
  }
  const adminUrl = String(env?.OPS_ALERT_ADMIN_URL ?? "").trim();
  lines.push(adminUrl
    ? `Admin 查看：${adminUrl}`
    : "Admin 告警中心查看。");
  lines.push(`排查标识：${alert.alert_key}`);
  return lines.join("\n");
}

// ---- lifecycle engine -------------------------------------------------
function newAlertId() {
  return `opsalert_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
}

// Whether an open alert should notify at `now`: first notification
// always (P0/P1), then per-severity re-notify while unacked.
// payload.renotify === false pins one-shot alerts (quota tiers).
export function shouldNotifyOpsAlert(alert, now) {
  if (!alert || alert.state !== "firing") return false;
  if (isObservedAlert(alert)) return false;
  const interval = RENOTIFY_MS[alert.severity ?? "P1"];
  if (!interval) return false;
  // Failed delivery backs off 15 min between rounds (each round
  // already retried 3 times); no 5-minute hammering of a broken
  // channel.
  if ((alert.delivery_state === "disabled"
      || alert.delivery_state === "not_configured")
      && alert.last_attempt_at) {
    // No channel: record once, then at most hourly re-checks --
    // never a DB write + log line every 5-minute tick.
    const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
    if (atMs - Date.parse(alert.last_attempt_at) < 60 * 60_000) {
      return false;
    }
  }
  if (alert.delivery_state === "failed" && alert.last_attempt_at) {
    const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
    if (atMs - Date.parse(alert.last_attempt_at) < 15 * 60_000) {
      return false;
    }
  }
  if (!alert.last_notified_at) return true;
  const payload = safeJson(alert.payload_json ?? alert.payload ?? {});
  if (payload.renotify === false) return false;
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  return atMs - Date.parse(alert.last_notified_at) >= interval;
}

// Deliver one notification round for a stored alert row and persist
// the outcome. `db` may be the epoch-fenced adapter or plain D1;
// writes are keyed by alert id + open state so a concurrent resolve
// cannot be overwritten back to firing.
export async function notifyOpsAlert({
  db, env = {}, alert, now, fetchFn, recovery = false,
}) {
  const atIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const text = formatOpsAlertText(
    recovery ? { ...alert, state: "resolved",
      resolved_at: alert.resolved_at ?? atIso } : alert,
    env);
  const deliveryMode = resolveOpsAlertDelivery(env);
  if ((deliveryMode.mode === "none" || !deliveryMode.configured)
      && alert.delivery_state === (deliveryMode.mode === "none"
        ? "disabled" : "not_configured")
      && alert.last_attempt_at
      && Date.parse(atIso) - Date.parse(alert.last_attempt_at)
        < 60 * 60_000) {
    return {
      deliveryState: alert.delivery_state, sent: false,
      sentChannels: [], attempts: 0, skipped: true,
      severity: alert.severity ?? "P1",
      payload: safeJson(alert.payload_json ?? {}),
    };
  }
  // Atomic send claim: only the UPDATE winner may send. Two
  // concurrent reconciles (incl. both creating the same P0, or
  // both resolving it) therefore send at most once. A claim
  // abandoned by a crashed sender can be stolen after 10 min.
  const claimToken = `claim_${crypto.randomUUID().replaceAll("-", "")}`;
  const stealBefore = new Date(
    Date.parse(atIso) - 10 * 60_000).toISOString();
  const phase1 = await hasOpsAlertPhase1Columns(db);
  const claimColumn = phase1 && await hasNotifyClaimColumn(db);
  let claimResult;
  if (claimColumn) {
    claimResult = await db.prepare(
      `UPDATE platform_ops_alerts
          SET notify_claim = ?, last_attempt_at = ?
        WHERE id = ?
          AND (notify_claim IS NULL OR last_attempt_at IS NULL
               OR last_attempt_at < ?)`,
    ).bind(claimToken, atIso, alert.id, stealBefore).run();
  } else if (phase1) {
    // Pre-0049 fallback CAS on the snapshot the caller read.
    claimResult = await db.prepare(
      `UPDATE platform_ops_alerts
          SET delivery_state = 'pending', last_attempt_at = ?
        WHERE id = ? AND last_attempt_at IS ?
          AND (delivery_state <> 'pending' OR last_attempt_at IS NULL
               OR last_attempt_at < ?)`,
    ).bind(atIso, alert.id, alert.last_attempt_at ?? null,
      stealBefore).run();
  }
  if (phase1 && (claimResult?.meta?.changes ?? 0) === 0) {
    return {
      deliveryState: alert.delivery_state ?? "pending",
      sent: false, sentChannels: [], attempts: 0,
      skipped: "claimed_by_other",
      severity: alert.severity ?? "P1",
      payload: safeJson(alert.payload_json ?? {}),
    };
  }
  let result;
  try {
    result = await deliverOpsAlertText(env, text, {
      fetchFn,
      idempotencyKey: `ops-alert:${alert.id}:${alert.notify_count ?? 0}:${recovery ? "recovery" : "firing"}`,
    });
  } catch (error) {
    // Release the claim so a later tick can retry the send.
    try {
      if (claimColumn) {
        await db.prepare(
          `UPDATE platform_ops_alerts SET notify_claim = NULL
            WHERE id = ? AND notify_claim = ?`,
        ).bind(alert.id, claimToken).run();
      }
    } catch { /* steal window covers a stuck claim */ }
    throw error;
  }
  const payload = safeJson(alert.payload_json ?? {});
  payload.deliveredChannels = result.sentChannels;
  let severity = alert.severity ?? "P1";
  if (result.deliveryState === "failed") {
    // Configured channel, 3 attempts, still undelivered: escalate.
    if (!payload.deliveryFailed) {
      payload.originalSeverity = severity;
    }
    payload.deliveryFailed = true;
    severity = "P0";
  } else if (result.sent) {
    delete payload.deliveryFailed;
    if (payload.originalSeverity) {
      severity = payload.originalSeverity;
      delete payload.originalSeverity;
    }
  }
  if (recovery && result.sent) payload.recoveryNotifiedAt = atIso;
  if (recovery && !result.sent) payload.recoveryAttemptAt = atIso;
  if (phase1) {
    await db.batch([db.prepare(
      `UPDATE platform_ops_alerts
          SET delivery_state = ?, delivery_attempts = ?,
              last_attempt_at = ?,
              last_notified_at = CASE WHEN ? THEN ? ELSE last_notified_at END,
              notify_count = notify_count + ?, severity = ?,
              payload_json = ?${claimColumn ? ", notify_claim = NULL" : ""}
        WHERE id = ?${claimColumn
          ? " AND (notify_claim = ? OR notify_claim IS NULL)" : ""}`,
    ).bind(result.deliveryState, result.attempts, atIso,
      result.sent ? 1 : 0, atIso, result.sent ? 1 : 0, severity,
      JSON.stringify(payload), alert.id,
      ...(claimColumn ? [claimToken] : []))]);
  } else {
    // Pre-0040 shape: old columns only, never fail the caller.
    await db.batch([db.prepare(
      `UPDATE platform_ops_alerts
          SET delivery_state = ?, last_attempt_at = ?,
              last_notified_at = CASE WHEN ? THEN ? ELSE last_notified_at END,
              notify_count = notify_count + ?, payload_json = ?
        WHERE id = ?`,
    ).bind(result.deliveryState, atIso,
      result.sent ? 1 : 0, atIso, result.sent ? 1 : 0,
      JSON.stringify(payload), alert.id)]);
  }
  log(result.sent ? "info" : "warn", "ops_alert_delivery", {
    subjectRef: alert.subject_ref ?? alert.node_ref,
    alertKey: alert.alert_key, kind: alert.kind, severity,
    deliveryState: result.deliveryState, attempts: result.attempts,
    recovery,
  });
  return { ...result, severity, payload };
}

// Reconcile desired alerts for the kinds this evaluator owns.
// desired: [{alertKey, kind, subjectRef, nodeRef?, severity,
//            payload, renotify?}]
// silentResolveKeys: open alerts to resolve without a recovery
// notice (e.g. single-channel payment alerts absorbed into the
// dual-channel P0). Such absorbed closes are stamped
// payload.absorbedResolve and never count as cooldown recurrences.
// Returns {fired, resolved, notified, open}.
export async function reconcileOpsAlerts({
  db, env = {}, desired = [], ownedKinds, now = new Date(), fetchFn,
  silentResolveKeys = new Set(), observeKinds,
}) {
  const observed = observeKinds ?? resolveObserveKinds(env);
  const at = now instanceof Date ? now : new Date(now);
  const atIso = at.toISOString();
  const owned = new Set(ownedKinds);
  for (const want of desired) {
    if (!owned.has(want.kind) || !isOpsAlertKind(want.kind)) {
      throw Object.assign(new Error("invalid_ops_alert_kind"),
        { code: "invalid_ops_alert_kind" });
    }
    if (!isSeverity(want.severity)) {
      throw Object.assign(new Error("invalid_ops_alert_severity"),
        { code: "invalid_ops_alert_severity" });
    }
  }
  if (!(await hasOpsAlertPhase1Columns(db))) {
    return reconcileOpsAlertsLegacy({
      db, env, desired, owned, now: at, fetchFn, silentResolveKeys,
    });
  }
  // Fail-closed reads: a failed read throws and writes nothing,
  // rather than resolving firing alerts on an empty guess.
  const open = (await db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE state IN ('firing', 'acked')`).all()
    .then((r) => r.results)) ?? [];
  const openOwned = open.filter((row) => owned.has(row.kind));
  const openByKey = new Map(openOwned.map((row) => [row.alert_key, row]));
  const desiredByKey = new Map(desired.map((want) => [want.alertKey, want]));

  const statements = [];
  const toNotify = [];
  const fired = [];
  for (const want of desired) {
    const existing = openByKey.get(want.alertKey);
    if (existing) {
      const existingPayload = safeJson(existing.payload_json);
      const payload = {
        ...existingPayload, ...want.payload,
        ...(want.renotify === false ? { renotify: false } : {}),
      };
      // Observe stamping follows current config: entering
      // observe silences future sends; leaving observe clears
      // the flag and (last_notified_at still null) the next
      // shouldNotify check sends the first formal notification.
      if (observed.has(want.kind)) payload.observe = true;
      else delete payload.observe;
      // Cooldown anti-flap (P1-1): a suppressed P3 row must NOT be
      // upgraded by later ticks while still desired inside the
      // cooldown window; only the 3rd-recurrence count (at creation
      // time) or cooldown expiry restores the original severity.
      const cooldownUntil = existingPayload.cooldownUntil
        ? Date.parse(existingPayload.cooldownUntil)
        : Date.parse(existing.first_fired_at) + COOLDOWN_MS;
      // Ack escalation: a confirmed fault that expands in scope
      // or rises in severity is NOT covered by the old ack. It
      // returns to firing and re-notifies once, bypassing the
      // ack and any cooldown suppression; the prior confirmation
      // moves to ackHistory. Downgrade / same-fault continuation
      // keeps the ack exactly as before.
      const coverage = ackCoverageOf(existing, existingPayload);
      const ackEscalated = existing.state === "acked"
        && !ackCoversDesired(coverage, want);
      let severity;
      if (ackEscalated) {
        severity = higherSeverity(existing.severity, want.severity);
        payload.ackHistory = [
          ...(Array.isArray(existingPayload.ackHistory)
            ? existingPayload.ackHistory : []),
          existingPayload.ack ?? {
            by: existing.acked_by, at: existing.acked_at,
            severity: coverage.severity,
            channels: coverage.channels,
            alertKey: existing.alert_key,
          },
        ];
        delete payload.ack;
        payload.escalatedFromAck = {
          severity: coverage.severity, channels: coverage.channels,
          toSeverity: want.severity,
          toChannels: want.payload?.channels ?? null, at: atIso,
        };
        delete payload.cooldownSuppressed;
        delete payload.cooldownUntil;
        delete payload.originalSeverity;
      } else if (existing.state === "acked") {
        severity = existing.severity;
        // Keep the recorded coverage in step with the payload
        // shape for legacy acks that predate payload.ack.
        if (!payload.ack && existing.acked_by) {
          payload.ack = {
            by: existing.acked_by, at: existing.acked_at,
            severity: coverage.severity,
            channels: coverage.channels,
            alertKey: existing.alert_key,
          };
        }
      } else if (existingPayload.cooldownSuppressed
          && at.getTime() < cooldownUntil) {
        severity = existing.severity; // stays P3, silent
        payload.cooldownSuppressed = true;
        payload.cooldownUntil = existingPayload.cooldownUntil
          ?? new Date(cooldownUntil).toISOString();
        payload.originalSeverity = existingPayload.originalSeverity
          ?? want.severity;
      } else if (existingPayload.cooldownSuppressed) {
        severity = want.severity; // cooldown expired, still firing
        delete payload.cooldownSuppressed;
        delete payload.cooldownUntil;
        delete payload.originalSeverity;
      } else {
        severity = higherSeverity(existing.severity, want.severity);
      }
      if (ackEscalated) {
        statements.push(db.prepare(
          `UPDATE platform_ops_alerts
              SET severity = ?, payload_json = ?, last_evaluated_at = ?,
                  state = 'firing', acked_by = NULL, acked_at = NULL,
                  last_notified_at = NULL, last_attempt_at = NULL
            WHERE id = ? AND state = 'acked'`,
        ).bind(severity, JSON.stringify(payload), atIso, existing.id));
      } else {
        statements.push(db.prepare(
          `UPDATE platform_ops_alerts
              SET severity = ?, payload_json = ?, last_evaluated_at = ?
            WHERE id = ? AND state IN ('firing', 'acked')`,
        ).bind(severity, JSON.stringify(payload), atIso, existing.id));
      }
      const merged = {
        ...existing, severity, payload_json: JSON.stringify(payload),
        ...(ackEscalated
          ? { state: "firing", acked_by: null, acked_at: null,
              last_notified_at: null, last_attempt_at: null }
          : {}),
      };
      if (shouldNotifyOpsAlert(merged, at)) toNotify.push(merged);
      continue;
    }
    // Cooldown / anti-flap: recurrences within 30 min of a resolve
    // are P3 records until the third one restores the severity.
    // Absorbed closes (payload.absorbedResolve, e.g. a single
    // payment channel merged into the dual-channel P0, or the dual
    // splitting back to a single) are NOT recurrences: the fault
    // never recovered, it only changed shape, so they must not
    // feed the cooldown -- otherwise the surviving single comes
    // back P3-silent while the channel is still down. Counted in
    // JS via safeJson instead of json_extract so a malformed
    // legacy payload_json counts as a real resolve instead of
    // throwing inside the query.
    const recentRows = (await db.prepare(
      `SELECT payload_json FROM platform_ops_alerts
        WHERE alert_key = ? AND state = 'resolved'
          AND resolved_at > ?`,
    ).bind(want.alertKey,
      new Date(at.getTime() - COOLDOWN_MS).toISOString()).all()
      .then((r) => r.results)) ?? [];
    const recent = recentRows.filter(
      (row) => !safeJson(row.payload_json).absorbedResolve).length;
    // Ack inheritance only honoured when the confirmation
    // covered this severity+scope. An uncovered inherit is an
    // escalation (e.g. acked single P1 -> dual P0): it fires
    // unacked, re-notifies, and bypasses the ordinary cooldown.
    const ackInheritRaw = want.ackInherit?.ackedBy
      ? want.ackInherit : null;
    const inheritCoverage = ackInheritRaw ? {
      severity: ackInheritRaw.coveredSeverity ?? want.severity,
      channels: ackInheritRaw.coveredChannels
        ?? want.payload?.channels ?? null,
    } : null;
    const inheritEscalated = Boolean(ackInheritRaw)
      && !ackCoversDesired(inheritCoverage, want);
    const suppressed = recent > 0 && recent < 3 && !inheritEscalated;
    const severity = suppressed ? "P3" : want.severity;
    const payload = {
      ...want.payload,
      ...(observed.has(want.kind) ? { observe: true } : {}),
      ...(want.renotify === false ? { renotify: false } : {}),
      ...(suppressed
        ? {
          cooldownSuppressed: true, originalSeverity: want.severity,
          cooldownUntil: new Date(at.getTime() + COOLDOWN_MS)
            .toISOString(),
        }
        : {}),
    };
    const ackInherit = inheritEscalated ? null : ackInheritRaw;
    if (ackInheritRaw) {
      payload.ackHistory = [
        ...(Array.isArray(ackInheritRaw.history)
          ? ackInheritRaw.history : []),
        ...(inheritEscalated ? [{
          by: ackInheritRaw.ackedBy, at: ackInheritRaw.ackedAt,
          severity: inheritCoverage.severity,
          channels: inheritCoverage.channels,
          alertKey: ackInheritRaw.inheritedFrom ?? null,
        }] : []),
      ];
      if (inheritEscalated) {
        payload.escalatedFromAck = {
          severity: inheritCoverage.severity,
          channels: inheritCoverage.channels,
          toSeverity: want.severity,
          toChannels: want.payload?.channels ?? null, at: atIso,
        };
      } else {
        payload.ack = {
          by: ackInheritRaw.ackedBy, at: ackInheritRaw.ackedAt,
          severity: inheritCoverage.severity,
          channels: inheritCoverage.channels,
          alertKey: want.alertKey,
          inheritedFrom: ackInheritRaw.inheritedFrom ?? null,
        };
      }
    }
    const row = {
      id: newAlertId(), alert_key: want.alertKey, kind: want.kind,
      node_ref: want.nodeRef ?? null, subject_ref: want.subjectRef,
      severity, state: ackInherit ? "acked" : "firing",
      first_fired_at: atIso,
      last_notified_at: null, last_attempt_at: null,
      last_evaluated_at: atIso, notify_count: 0, delivery_attempts: 0,
      acked_by: ackInherit?.ackedBy ?? null,
      acked_at: ackInherit?.ackedAt ?? null, resolved_at: null,
      delivery_state: observed.has(want.kind)
        || resolveOpsAlertDelivery(env).mode === "none"
        ? "disabled" : "pending",
      payload_json: JSON.stringify(payload),
    };
    statements.push(db.prepare(
      `INSERT INTO platform_ops_alerts
         (id, alert_key, kind, node_ref, subject_ref, severity, state,
          first_fired_at, last_evaluated_at, delivery_state,
          acked_by, acked_at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(alert_key) WHERE state IN ('firing', 'acked')
       DO NOTHING`,
    ).bind(row.id, row.alert_key, row.kind, row.node_ref,
      row.subject_ref, row.severity, row.state, atIso, atIso,
      row.delivery_state, row.acked_by, row.acked_at,
      row.payload_json));
    fired.push(want.alertKey);
    if (shouldNotifyOpsAlert(row, at)) toNotify.push(row);
  }

  const resolvedRows = [];
  for (const row of openOwned) {
    if (desiredByKey.has(row.alert_key)) continue;
    resolvedRows.push(row);
    if (silentResolveKeys.has(row.alert_key)) {
      // Absorbed close: mark the row in the same UPDATE (keeping
      // the rest of the payload, incl. any ack trail in the row's
      // acked_by/acked_at columns) so the cooldown recurrence
      // count above can tell it apart from a real recovery.
      const payload = {
        ...safeJson(row.payload_json), absorbedResolve: true,
      };
      statements.push(db.prepare(
        `UPDATE platform_ops_alerts
            SET state = 'resolved', resolved_at = ?, payload_json = ?
          WHERE id = ? AND state IN ('firing', 'acked')`,
      ).bind(atIso, JSON.stringify(payload), row.id));
    } else {
      statements.push(db.prepare(
        `UPDATE platform_ops_alerts
            SET state = 'resolved', resolved_at = ?
          WHERE id = ? AND state IN ('firing', 'acked')`,
      ).bind(atIso, row.id));
    }
  }
  if (statements.length > 0) await db.batch(statements);

  let notified = 0;
  for (const row of toNotify) {
    const result = await notifyOpsAlert({
      db, env, alert: row, now: at, fetchFn,
    });
    if (result.sent) notified += 1;
  }
  for (const row of resolvedRows) {
    const payload = safeJson(row.payload_json);
    const wantsRecovery = (row.severity === "P0" || row.severity === "P1")
      && !payload.cooldownSuppressed
      && !payload.observe
      && !silentResolveKeys.has(row.alert_key);
    if (!wantsRecovery) continue;
    const result = await notifyOpsAlert({
      db, env, alert: { ...row, resolved_at: atIso }, now: at, fetchFn,
      recovery: true,
    });
    if (result.sent) notified += 1;
  }
  log("info", "ops_alert_reconcile", {
    ownedKinds: [...owned], fired: fired.length,
    resolved: resolvedRows.length, notified,
  });
  return {
    fired,
    resolved: resolvedRows.map((row) => row.alert_key),
    notified,
    open: desired.map((want) => want.alertKey),
  };
}

// Pre-0040 fallback (deploy-order guard): old-shape rows only for
// the kinds the old CHECK admits; newer kinds are skipped with a
// log line instead of throwing. Delivery still works; severity /
// ack / cooldown semantics wait for 0040.
const LEGACY_KINDS = new Set([
  "collector_stall", "node_quota", "node_degraded",
]);
async function reconcileOpsAlertsLegacy({
  db, env, desired, owned, now, fetchFn, silentResolveKeys,
}) {
  const atIso = now.toISOString();
  const open = (await db.prepare(
    `SELECT * FROM platform_ops_alerts WHERE state = 'firing'`).all()
    .then((r) => r.results)) ?? [];
  const openOwned = open.filter((row) => owned.has(row.kind));
  const openByKey = new Map(openOwned.map((row) => [row.alert_key, row]));
  const desiredByKey = new Map();
  const statements = [];
  const toNotify = [];
  const fired = [];
  for (const want of desired) {
    if (!LEGACY_KINDS.has(want.kind)) {
      log("warn", "ops_alert_skipped_pre_0040", {
        subjectRef: want.subjectRef, kind: want.kind,
      });
      continue;
    }
    desiredByKey.set(want.alertKey, want);
    const existing = openByKey.get(want.alertKey);
    if (existing) {
      const merged = { ...existing, severity: want.severity };
      if (shouldNotifyOpsAlert(merged, now)) toNotify.push(merged);
      continue;
    }
    const row = {
      id: newAlertId(), alert_key: want.alertKey, kind: want.kind,
      node_ref: want.nodeRef ?? want.subjectRef, state: "firing",
      severity: want.severity, first_fired_at: atIso,
      last_notified_at: null, notify_count: 0,
      delivery_state: "pending",
      payload_json: JSON.stringify(want.payload),
    };
    statements.push(db.prepare(
      `INSERT INTO platform_ops_alerts
         (id, alert_key, kind, node_ref, state, first_fired_at,
          delivery_state, payload_json)
       VALUES (?, ?, ?, ?, 'firing', ?, 'pending', ?)
       ON CONFLICT(alert_key) WHERE state = 'firing' DO NOTHING`,
    ).bind(row.id, row.alert_key, row.kind, row.node_ref, atIso,
      row.payload_json));
    fired.push(want.alertKey);
    if (shouldNotifyOpsAlert(row, now)) toNotify.push(row);
  }
  const resolvedRows = [];
  for (const row of openOwned) {
    if (desiredByKey.has(row.alert_key)) continue;
    resolvedRows.push(row);
    statements.push(db.prepare(
      `UPDATE platform_ops_alerts
          SET state = 'resolved', resolved_at = ?
        WHERE id = ? AND state = 'firing'`,
    ).bind(atIso, row.id));
  }
  if (statements.length > 0) await db.batch(statements);
  let notified = 0;
  for (const row of toNotify) {
    const result = await notifyOpsAlert({
      db, env, alert: row, now, fetchFn,
    });
    if (result.sent) notified += 1;
  }
  for (const row of resolvedRows) {
    if (silentResolveKeys.has(row.alert_key)) continue;
    const result = await notifyOpsAlert({
      db, env,
      alert: { ...row, severity: "P1", resolved_at: atIso },
      now, fetchFn, recovery: true,
    });
    if (result.sent) notified += 1;
  }
  return {
    fired, resolved: resolvedRows.map((row) => row.alert_key),
    notified, open: [...desiredByKey.keys()],
    legacyPre0040: true,
  };
}

// Ack: record who confirmed, stop re-notification, keep the alert
// open until the signal recovers. Idempotent for an already-acked
// row (first ack wins). Returns the row or null.
export async function ackOpsAlert({ db, alertId, ackedBy, now }) {
  const atIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const row = await db.prepare(
    "SELECT * FROM platform_ops_alerts WHERE id = ?").bind(alertId).first();
  if (!row || row.state === "resolved") return null;
  if (row.state === "acked") return row;
  // Record exactly what this confirmation covers (severity +
  // channels/scope) so a later expansion/escalation can be told
  // apart from same-fault continuation.
  const payload = safeJson(row.payload_json);
  payload.ack = {
    by: ackedBy, at: atIso,
    severity: row.severity ?? "P1",
    channels: Array.isArray(payload.channels) ? payload.channels : null,
    scope: payload.scope ?? row.subject_ref ?? null,
    alertKey: row.alert_key,
  };
  await db.batch([db.prepare(
    `UPDATE platform_ops_alerts
        SET state = 'acked', acked_by = ?, acked_at = ?,
            payload_json = ?
      WHERE id = ? AND state = 'firing'`,
  ).bind(ackedBy, atIso, JSON.stringify(payload), alertId)]);
  return db.prepare("SELECT * FROM platform_ops_alerts WHERE id = ?")
    .bind(alertId).first();
}
