// Slope billing (斜率入账, 2026-12-31, Yi approved): apply the
// dynamic cost multiplier's control value m_ctl to user traffic.
//
// Design invariants (do not break):
//   1. Samples/rollups stay RAW bytes. m_obs = exit / user ledger
//      and gap D are computed from raw; billed bytes live only in
//      platform_slope_billing_ledger (migration 0047).
//   2. Gray switch defaults OFF. SLOPE_BILLING_MODE=off|shadow|
//      enforce; anything else (incl. unset) is off, fail-closed.
//      shadow records would-be billed bytes for every account and
//      deducts nothing. enforce counts extra bytes against quota
//      ONLY for SLOPE_BILLING_ALLOWLIST accounts (comma-separated
//      account ids, or the explicit "*" for everyone); accounts
//      outside the allowlist keep getting shadow rows so the
//      comparison report stays complete during gray rollout.
//   3. Enforce never bills on a fabricated, frozen, red-band or
//      stale multiplier: without a fresh green/yellow reconciled
//      control row for the node it degrades to shadow (at the
//      1.20 anchor with multiplier_source='anchor_fallback' when
//      no row exists, else at the held control value for the
//      comparison report). 超红/冻结/过期只记影子、先告警，
//      绝不按问题系数扣用户。
//   4. Rollback: mode=off returns new samples to 1.0 at once.
//      Already-enforced extra bytes stay counted for their cycle
//      (不追溯) unless reversal rows cancel them (冲正, signed
//      extra_bytes, original row untouched). Both are supported;
//      which one a rollback uses is an operator decision, and the
//      reversal path is reverseSlopeBillingRows() below.
//   5. Pre-0047 (ledger table absent) everything degrades to
//      today's behavior: metering writes raw only, quota reads
//      raw only, Admin report is not_collected. A slope fault
//      must never break metering or blank a panel.

import {
  COST_MULTIPLIER_MAX, COST_MULTIPLIER_MIN, COST_MULTIPLIER_TARGET,
} from "./cost-multiplier.mjs";
import { NODE_TRAFFIC_NODE_CHANNELS }
  from "./commerce/node-traffic-metering-isolated.mjs";

export const SLOPE_BILLING_MODE_ENV = "SLOPE_BILLING_MODE";
export const SLOPE_BILLING_ALLOWLIST_ENV = "SLOPE_BILLING_ALLOWLIST";
export const SLOPE_BILLING_MODES = Object.freeze(
  ["off", "shadow", "enforce"]);

export function resolveSlopeBillingConfig(env) {
  const rawMode = String(env?.[SLOPE_BILLING_MODE_ENV] ?? "")
    .trim().toLowerCase();
  const mode = SLOPE_BILLING_MODES.includes(rawMode) ? rawMode : "off";
  const allowlist = new Set(
    String(env?.[SLOPE_BILLING_ALLOWLIST_ENV] ?? "")
      .split(",").map((v) => v.trim()).filter(Boolean));
  return { mode, allowlist };
}

// Enforce applies to allowlisted accounts only; "*" is the
// explicit everyone switch (never implied by an empty list).
export function slopeEnforceApplies(config, accountId) {
  if (config?.mode !== "enforce") return false;
  return config.allowlist.has("*")
    || (typeof accountId === "string" && config.allowlist.has(accountId));
}

const CHANNEL_NODE = new Map();
for (const [nodeRef, channels] of Object.entries(NODE_TRAFFIC_NODE_CHANNELS)) {
  for (const channel of channels) CHANNEL_NODE.set(channel, nodeRef);
}
export function nodeRefForChannel(channelRef) {
  return CHANNEL_NODE.get(channelRef) ?? null;
}

// Billing coefficient precision: the multiplier is quantized to
// 3 decimals BEFORE billing, and disclosure prints the same
// quantized value, so the published coefficient is exactly the
// billed one (1.233 bills and reads ×1.233, never ×1.23).
export function quantizeSlopeMultiplier(multiplier) {
  const m = Number(multiplier);
  if (!Number.isFinite(m)) return null;
  return Math.round(m * 1000) / 1000;
}
export function formatSlopeMultiplier(multiplier) {
  const q = quantizeSlopeMultiplier(multiplier);
  if (q === null) return null;
  // 3 decimals, trailing zero trimmed to a 2-decimal floor:
  // 1.233 -> "1.233", 1.20 -> "1.20".
  return q.toFixed(3).replace(/0$/, "");
}

// Pure billed-bytes math. Multiplier is sanity-clamped to the
// control law's hard bounds; a non-finite/out-of-band value
// returns null so the caller records nothing rather than billing
// on garbage. Rounding is per direction, half-up (Math.round),
// matching how a user would recompute 1 GB x 1.233 by hand.
export function computeSlopeBilling({
  rawUploadBytes, rawDownloadBytes, multiplier,
} = {}) {
  const raw = Number(multiplier);
  if (!Number.isFinite(raw)
      || raw < COST_MULTIPLIER_MIN || raw > COST_MULTIPLIER_MAX) {
    return null;
  }
  const m = quantizeSlopeMultiplier(raw);
  const up = Number(rawUploadBytes) || 0;
  const down = Number(rawDownloadBytes) || 0;
  if (up < 0 || down < 0) return null;
  const billedUploadBytes = Math.round(up * m);
  const billedDownloadBytes = Math.round(down * m);
  const rawTotalBytes = up + down;
  const billedTotalBytes = billedUploadBytes + billedDownloadBytes;
  return {
    multiplier: m,
    rawUploadBytes: up,
    rawDownloadBytes: down,
    rawTotalBytes,
    billedUploadBytes,
    billedDownloadBytes,
    billedTotalBytes,
    extraBytes: billedTotalBytes - rawTotalBytes,
  };
}

// Enforce freshness: reconciliation lands daily, so the latest
// row is normally yesterday (Beijing). One missed tick (age 2)
// still bills; older, future-dated, frozen or red-band rows are
// shadow-only (invariant 3). Age is Beijing-day arithmetic
// against the sample's observed time, not wall-clock luck.
export const SLOPE_CONTROL_MAX_AGE_DAYS = 2;
const beijingDayMs = (iso) => {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const bj = new Date(ms + 8 * 3600_000);
  return Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate());
};
export function slopeControlEnforceable(control, atIso) {
  if (!control) return false;
  if (!["green", "yellow"].includes(control.status)) return false;
  const dayMs = Date.parse(`${control.beijingDay}T00:00:00Z`);
  const atMs = beijingDayMs(atIso ?? new Date().toISOString());
  if (!Number.isFinite(dayMs) || atMs === null) return false;
  const ageDays = (atMs - dayMs) / 86_400_000;
  return ageDays >= 0 && ageDays <= SLOPE_CONTROL_MAX_AGE_DAYS;
}

// Latest reconciled control multiplier for a node, or null when
// there is no measured row yet (pre-0045 / no data). Never throws.
// `enforceable` carries the frozen/red/stale gate so every caller
// (billing, disclosure) judges the same way.
export async function latestControlMultiplier(db, nodeRef, atIso) {
  if (!db || !nodeRef) return null;
  try {
    const row = await db.prepare(
      `SELECT cost_multiplier_control, multiplier_status, beijing_day
         FROM platform_metering_daily_reconciliation
        WHERE node_ref = ? AND cost_multiplier_control IS NOT NULL
        ORDER BY beijing_day DESC LIMIT 1`,
    ).bind(nodeRef).first();
    const value = Number(row?.cost_multiplier_control);
    if (!Number.isFinite(value)
        || value < COST_MULTIPLIER_MIN || value > COST_MULTIPLIER_MAX) {
      return null;
    }
    const control = {
      multiplier: quantizeSlopeMultiplier(value),
      status: row.multiplier_status ?? null,
      beijingDay: row.beijing_day ?? null,
    };
    control.enforceable = slopeControlEnforceable(control, atIso);
    return control;
  } catch {
    return null;
  }
}

// Current disclosure control: first known node with a reconciled
// control value (JP first in the static map), else null
// (disclosure falls back to the anchor, labelled as such by
// mode/applies semantics). Returns the whole control object so
// disclosure can refuse "applies" on frozen/red/stale rows.
export async function currentControlMultiplier(db, atIso) {
  for (const nodeRef of Object.keys(NODE_TRAFFIC_NODE_CHANNELS)) {
    const control = await latestControlMultiplier(db, nodeRef, atIso);
    if (control) return control;
  }
  return null;
}

// Decide the ledger row for one metered sample, or null when
// slope billing is off. Enforce without a fresh green/yellow
// control value degrades to shadow (invariant 3).
export async function planSlopeLedgerRow(db, config, {
  sampleId, accountId, entitlementId, channelRef,
  rawUploadBytes, rawDownloadBytes, cycleStartedAt, observedAt,
} = {}) {
  if (!config || config.mode === "off") return null;
  const nodeRef = nodeRefForChannel(channelRef);
  const control = await latestControlMultiplier(db, nodeRef, observedAt);
  const wantsEnforce = slopeEnforceApplies(config, accountId);
  const kind = wantsEnforce && control?.enforceable
    ? "enforce" : "shadow";
  const multiplier = control?.multiplier ?? COST_MULTIPLIER_TARGET;
  const computed = computeSlopeBilling({
    rawUploadBytes, rawDownloadBytes, multiplier,
  });
  if (!computed) return null;
  return {
    id: `slope_${String(sampleId).replace(/^usage_/, "")}`,
    sampleId,
    accountId,
    entitlementId,
    channelRef: channelRef ?? null,
    nodeRef,
    kind,
    ...computed,
    multiplierSource: control ? "control" : "anchor_fallback",
    cycleStartedAt: cycleStartedAt ?? null,
    observedAt,
  };
}

export const SLOPE_LEDGER_INSERT_SQL =
  `INSERT INTO platform_slope_billing_ledger(id,sample_id,account_id,
     entitlement_id,channel_ref,node_ref,kind,raw_upload_bytes,
     raw_download_bytes,raw_total_bytes,multiplier,multiplier_source,
     billed_total_bytes,extra_bytes,cycle_started_at,observed_at,
     reversal_of,reason,created_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?)
   ON CONFLICT(sample_id) WHERE sample_id IS NOT NULL DO NOTHING`;

export function slopeLedgerInsertArgs(row, createdAt) {
  return [
    row.id, row.sampleId, row.accountId, row.entitlementId,
    row.channelRef, row.nodeRef, row.kind, row.rawUploadBytes,
    row.rawDownloadBytes, row.rawTotalBytes, row.multiplier,
    row.multiplierSource, row.billedTotalBytes, row.extraBytes,
    row.cycleStartedAt, row.observedAt, createdAt,
  ];
}

// Table-existence probe with a small cache: positive forever
// (migrations don't un-apply), negative for 60s so the deploy
// window (Worker before 0047) self-heals without a restart.
let ledgerTableKnown = false;
let ledgerTableCheckedAt = 0;
export async function slopeLedgerTableExists(db) {
  if (ledgerTableKnown) return true;
  const now = Date.now();
  if (now - ledgerTableCheckedAt < 60_000) return false;
  ledgerTableCheckedAt = now;
  try {
    const row = await db.prepare(
      `SELECT 1 AS ok FROM sqlite_master
        WHERE type='table' AND name='platform_slope_billing_ledger'`,
    ).first();
    ledgerTableKnown = Boolean(row);
  } catch {
    ledgerTableKnown = false;
  }
  return ledgerTableKnown;
}
// Test hook: the cache is per-isolate module state.
export function resetSlopeLedgerTableCache() {
  ledgerTableKnown = false;
  ledgerTableCheckedAt = 0;
}

// Enforced extra bytes counting against one entitlement's
// current cycle (enforce + reversal rows stamped with that cycle
// start). 0 pre-0047 / on any read fault: quota falls back to
// raw, never mass-suspends on a slope read error.
export async function enforcedExtraBytes(db, {
  entitlementId, cycleStartedAt,
} = {}) {
  if (!db || !entitlementId) return 0;
  if (!await slopeLedgerTableExists(db)) return 0;
  try {
    const row = cycleStartedAt
      ? await db.prepare(
        `SELECT COALESCE(SUM(extra_bytes),0) AS extra
           FROM platform_slope_billing_ledger
          WHERE entitlement_id=? AND kind IN ('enforce','reversal')
            AND cycle_started_at=?`,
      ).bind(entitlementId, cycleStartedAt).first()
      : await db.prepare(
        `SELECT COALESCE(SUM(extra_bytes),0) AS extra
           FROM platform_slope_billing_ledger
          WHERE entitlement_id=? AND kind IN ('enforce','reversal')`,
      ).bind(entitlementId).first();
    return Number(row?.extra ?? 0) || 0;
  } catch {
    return 0;
  }
}

// 冲正: write reversal rows cancelling enforce rows (by id list
// or whole entitlement+cycle). Originals stay untouched; the
// reversal carries negative extra_bytes in the same cycle, so
// quota/display net to raw again. Idempotent: an enforce row
// already reversed is skipped. Returns rows written. Caller is
// responsible for authorization (Admin write gate + fresh MFA)
// before invoking; this helper only does the ledger math.
export async function reverseSlopeBillingRows(db, {
  entitlementId, cycleStartedAt = null, ledgerIds = null,
  reason, now = new Date().toISOString(),
} = {}) {
  if (!db || !entitlementId || !reason) {
    throw Object.assign(new Error("invalid_reversal"),
      { code: "invalid_reversal" });
  }
  let rows;
  if (Array.isArray(ledgerIds) && ledgerIds.length) {
    const marks = ledgerIds.map(() => "?").join(",");
    rows = (await db.prepare(
      `SELECT * FROM platform_slope_billing_ledger
        WHERE entitlement_id=? AND kind='enforce' AND id IN (${marks})`,
    ).bind(entitlementId, ...ledgerIds).all()).results ?? [];
  } else {
    rows = (await db.prepare(
      `SELECT * FROM platform_slope_billing_ledger
        WHERE entitlement_id=? AND kind='enforce'
          AND (? IS NULL OR cycle_started_at=?)`,
    ).bind(entitlementId, cycleStartedAt, cycleStartedAt).all())
      .results ?? [];
  }
  let written = 0;
  for (const row of rows) {
    const reversalId = `slope_rev_${row.id.replace(/^slope_/, "")}`;
    const result = await db.prepare(
      `INSERT INTO platform_slope_billing_ledger(id,sample_id,
         account_id,entitlement_id,channel_ref,node_ref,kind,
         raw_upload_bytes,raw_download_bytes,raw_total_bytes,
         multiplier,multiplier_source,billed_total_bytes,extra_bytes,
         cycle_started_at,observed_at,reversal_of,reason,created_at)
       VALUES(?,NULL,?,?,?,?, 'reversal',0,0,0,?,?,0,?,?,?,?,?,?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(
      reversalId, row.account_id, row.entitlement_id, row.channel_ref,
      row.node_ref, row.multiplier, row.multiplier_source,
      -Number(row.extra_bytes || 0), row.cycle_started_at,
      row.observed_at, row.id, String(reason).slice(0, 200), now,
    ).run();
    written += Number(result?.meta?.changes ?? 0);
  }
  return written;
}

// User-visible disclosure (套餐页/用量页口径). The coefficient is
// always shown with its effective state: shadow/off must say
// plainly that deduction is still 1.0, so publishing the number
// early for transparency never reads as already-charging.
export function slopeBillingDisclosure({
  config, multiplier, multiplierEnforceable = true, accountId,
} = {}) {
  const hasMultiplier = multiplier !== null && multiplier !== undefined
    && Number.isFinite(Number(multiplier));
  // No fresh green/yellow control value -> billing degrades to
  // shadow, so disclosure must not claim the coefficient is in
  // effect (frozen/red/stale rows included).
  const applies = slopeEnforceApplies(config, accountId)
    && hasMultiplier && multiplierEnforceable === true;
  const shown = hasMultiplier
    ? quantizeSlopeMultiplier(multiplier) : COST_MULTIPLIER_TARGET;
  const coef = formatSlopeMultiplier(shown);
  return {
    billing_multiplier: shown,
    billing_multiplier_applies: applies,
    billing_multiplier_mode: config?.mode ?? "off",
    billing_multiplier_label_zh: applies
      ? `流量系数 ×${coef}`
      : `流量系数 ×${coef}（未生效，当前按 ×1.00 计量）`,
    billing_multiplier_label_en: applies
      ? `Traffic coefficient ×${coef}`
      : `Traffic coefficient ×${coef} (not in effect; currently ×1.00)`,
    billing_multiplier_notice_zh: applies
      ? `套餐流量按系数 ×${coef} 计入额度：实际使用 1 GB 计 ${coef} GB。`
        + "系数随节点实际成本动态调整，调整会在用量页提前公示，"
        + "已计入的流量不追溯重算。"
      : "当前套餐流量按实际使用量 1:1 计入额度（系数 ×1.00）。"
        + `公示系数 ×${coef} 为节点成本参考值，尚未生效；`
        + "如未来启用，会提前公示生效时间与系数。",
    billing_multiplier_notice_en: applies
      ? `Plan traffic counts at ×${coef}: 1 GB used counts as `
        + `${coef} GB of quota. The coefficient follows actual node `
        + "cost, changes are announced on the usage page in advance, "
        + "and already-counted traffic is never recalculated."
      : "Plan traffic currently counts 1:1 against quota (×1.00). "
        + `The published ×${coef} is a node-cost reference and is not `
        + "in effect; any future activation will be announced in "
        + "advance with its effective date and coefficient.",
  };
}

// Shadow-vs-actual comparison report for Admin: per Beijing day
// and kind, raw (actual deduction basis) vs billed (shadow or
// enforced) and the difference, so gray rollout is judged on
// numbers before anyone flips enforce. not_collected pre-0047.
export async function slopeBillingReport(db, {
  days = 7, config = { mode: "off", allowlist: new Set() },
  generatedAt = new Date().toISOString(),
} = {}) {
  const base = {
    schemaVersion: "admin-slope-billing/v1",
    generatedAt,
    mode: config.mode,
    allowlist_size: config.allowlist?.size ?? 0,
    status: "not_collected",
    days: [],
    totals: null,
  };
  if (!db) return base;
  let rows;
  try {
    const since = new Date(
      Date.parse(generatedAt) - days * 86_400_000).toISOString();
    rows = (await db.prepare(
      `SELECT date(observed_at, '+8 hours') AS beijing_day, kind,
              COUNT(*) AS samples,
              COUNT(DISTINCT account_id) AS accounts,
              COALESCE(SUM(raw_total_bytes),0) AS raw_bytes,
              COALESCE(SUM(billed_total_bytes),0) AS billed_bytes,
              COALESCE(SUM(extra_bytes),0) AS extra_bytes,
              AVG(multiplier) AS avg_multiplier
         FROM platform_slope_billing_ledger
        WHERE observed_at >= ?
        GROUP BY beijing_day, kind
        ORDER BY beijing_day DESC, kind`,
    ).bind(since).all()).results ?? [];
  } catch {
    return base;
  }
  const gb = (bytes) => Number(bytes ?? 0) / 1e9;
  const dayRows = rows.map((row) => ({
    beijing_day: row.beijing_day,
    kind: row.kind,
    samples: Number(row.samples ?? 0),
    accounts: Number(row.accounts ?? 0),
    raw_gb: gb(row.raw_bytes),
    billed_gb: gb(row.billed_bytes),
    extra_gb: gb(row.extra_bytes),
    // 差额率: extra over raw, the number gray rollout is judged by.
    extra_ratio: Number(row.raw_bytes) > 0
      ? Number(row.extra_bytes) / Number(row.raw_bytes) : null,
    avg_multiplier: row.avg_multiplier ?? null,
  }));
  const totals = { shadow: null, enforce: null, reversal: null };
  for (const kind of Object.keys(totals)) {
    const subset = dayRows.filter((r) => r.kind === kind);
    if (!subset.length) continue;
    const rawGb = subset.reduce((s, r) => s + r.raw_gb, 0);
    const extraGb = subset.reduce((s, r) => s + r.extra_gb, 0);
    totals[kind] = {
      samples: subset.reduce((s, r) => s + r.samples, 0),
      raw_gb: rawGb,
      billed_gb: subset.reduce((s, r) => s + r.billed_gb, 0),
      extra_gb: extraGb,
      extra_ratio: rawGb > 0 ? extraGb / rawGb : null,
    };
  }
  return {
    ...base,
    status: dayRows.length ? "collected" : "empty",
    days: dayRows,
    totals,
  };
}
