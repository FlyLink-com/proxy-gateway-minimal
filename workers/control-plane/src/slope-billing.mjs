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
//   3. Enforce never bills the CORRECTION layer on a fabricated,
//      frozen, red-band or stale multiplier. Layer split
//      (2027-01-01, Yi ruling "基础倍率是不能停的"; migration
//      0051): the multiplier decomposes into the base layer
//      (anchor, constant; 1.50 since the 2027-01-01 raise) and
//      the correction layer
//      (control - anchor). The base layer ALWAYS truly bills
//      under enforce, in every state. The correction layer
//      follows the judgement band: fresh green/yellow bills it
//      in full; red/frozen pauses its accrual -- the sample's
//      ledger row stays kind='enforce' with extra_bytes equal
//      to the base extra only, and the correction extra is
//      recorded in correction_extra_bytes with
//      correction_state='shadow'.
//      Amendment (Yi ruling 2027-01-01 06:02-06:06 PST,
//      migration 0054): RED days no longer record the
//      correction shadow at all -- the observation is
//      untrustworthy, so a shadow figure would be fabricated;
//      the row writes correction_extra_bytes=0 /
//      correction_state='none' and only the day's status event
//      (the reconciliation row) remains. FROZEN days still
//      record the correction shadow, but marked
//      correction_verification='unverified': it stays out of
//      the verified shadow aggregate in the difference report
//      until reconciliation verifies the day (evaluator hook
//      in metering-health.mjs, or verifySlopeCorrectionShadow
//      for an operator), and a day that can never be verified
//      is written off like red (voidSlopeCorrectionShadow:
//      state 'void', bytes zeroed, row kept). Yellow books
//      strictly by the control law -- the band is not a
//      bypass. Stale green/yellow rows and
//      insufficient_sample still degrade the whole sample to
//      shadow (no fresh measurement, nothing bills), as does a
//      missing control row (anchor shadow,
//      multiplier_source='anchor_fallback'). When a later
//      reconciliation lands back in green/yellow, the
//      correction layer resumes billing automatically -- the
//      gate is the latest row's status, nothing is latched.
//      No catch-up: base bytes skipped while a freeze predates
//      this split are never backfilled or reversed into the
//      ledger; the split starts clean from its deploy day.
//      超红/冻结只暂停修正层、先告警，基础层照常入账；
//      过期/无测量仍整单影子，绝不按问题系数扣用户。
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

// Layer split of one sample's billed bytes. The base layer is
// the anchor applied to the same raw bytes (per-direction
// rounding identical to computeSlopeBilling, so base + correction
// always recomposes the full billed total exactly); the
// correction layer is the remainder above the anchor. A control
// at or below the anchor has no positive correction layer: the
// whole extra attributes to the base side and correctionExtra
// is 0 (never negative). Returns null on the same garbage
// inputs computeSlopeBilling rejects.
export function computeSlopeBillingSplit({
  rawUploadBytes, rawDownloadBytes, multiplier,
} = {}) {
  const full = computeSlopeBilling({
    rawUploadBytes, rawDownloadBytes, multiplier,
  });
  if (!full) return null;
  if (full.multiplier <= COST_MULTIPLIER_TARGET) {
    return { full, base: full, baseExtraBytes: full.extraBytes,
      correctionExtraBytes: 0 };
  }
  const base = computeSlopeBilling({
    rawUploadBytes, rawDownloadBytes,
    multiplier: COST_MULTIPLIER_TARGET,
  });
  return {
    full, base,
    baseExtraBytes: base.extraBytes,
    correctionExtraBytes: full.extraBytes - base.extraBytes,
  };
}

// Correction-layer gate: red/frozen control rows pause the
// correction layer (base still bills under enforce). Age does
// not gate this path -- the base layer is the constant anchor
// and does not depend on the row's freshness; a held frozen
// value must not stop the base layer either.
export function slopeControlCorrectionPaused(control) {
  return control?.status === "red" || control?.status === "frozen";
}

// Enforce freshness: reconciliation lands daily, so the latest
// row is normally yesterday (Beijing). One missed tick (age 2)
// still bills the correction layer; older or future-dated rows
// are shadow-only for the correction layer (invariant 3). Age
// is Beijing-day arithmetic against the sample's observed time,
// not wall-clock luck.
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
// slope billing is off. Layer semantics (invariant 3):
//   fresh green/yellow + enforce-eligible -> kind='enforce',
//     extra = base + correction (both truly bill);
//   red/frozen + enforce-eligible -> kind='enforce', extra =
//     base only, correction recorded as shadow (0051 columns);
//   anything else -> kind='shadow' at the held control value
//     (or the anchor when no control row exists).
// Pre-0051 (split columns absent) the red/frozen path falls
// back to the legacy whole-sample shadow, so the deploy window
// behaves exactly as before until the migration lands.
export async function planSlopeLedgerRow(db, config, {
  sampleId, accountId, entitlementId, channelRef,
  rawUploadBytes, rawDownloadBytes, cycleStartedAt, observedAt,
} = {}) {
  if (!config || config.mode === "off") return null;
  const nodeRef = nodeRefForChannel(channelRef);
  const control = await latestControlMultiplier(db, nodeRef, observedAt);
  const wantsEnforce = slopeEnforceApplies(config, accountId);
  const multiplier = control?.multiplier ?? COST_MULTIPLIER_TARGET;
  const split = computeSlopeBillingSplit({
    rawUploadBytes, rawDownloadBytes, multiplier,
  });
  if (!split) return null;
  const layerSplit = await slopeLedgerLayerSplitSupported(db);
  const verificationSplit = layerSplit
    && await slopeLedgerVerificationSupported(db);
  const planned = {
    id: `slope_${String(sampleId).replace(/^usage_/, "")}`,
    sampleId,
    accountId,
    entitlementId,
    channelRef: channelRef ?? null,
    nodeRef,
    multiplierSource: control ? "control" : "anchor_fallback",
    cycleStartedAt: cycleStartedAt ?? null,
    observedAt,
    layerSplit,
    verificationSplit,
    baseExtraBytes: split.baseExtraBytes,
    correctionExtraBytes: split.correctionExtraBytes,
    correctionState: split.correctionExtraBytes !== 0
      ? "shadow" : "none",
    // Only the frozen paused path below downgrades this to
    // 'unverified' (0054); every other shadow record is a
    // plain measurement and counts as verified.
    correctionVerification: "verified",
  };
  if (wantsEnforce && control?.enforceable) {
    return {
      ...planned, kind: "enforce", ...split.full,
      correctionState: split.correctionExtraBytes !== 0
        ? "enforced" : "none",
    };
  }
  if (wantsEnforce && layerSplit
      && slopeControlCorrectionPaused(control)) {
    // Red/frozen: the base layer keeps billing (extra_bytes is
    // the base extra only, so quota counts exactly that).
    // Audit note: `multiplier` on such a split row records the
    // held CONTROL value, not the effective billed coefficient
    // -- billed_total_bytes is base-layer only, so for split
    // rows billed != raw x multiplier by design; the effective
    // coefficient is the anchor, and correction_state says
    // where the rest went. Report avg_multiplier on frozen
    // days therefore still shows the control value.
    if (control.status === "red") {
      // Red (Yi ruling 2027-01-01): the correction extra is
      // NOT recorded, not even as shadow -- a red day's
      // observation is untrustworthy, so any shadow figure
      // would be fabricated and would pollute the difference
      // ledger. The row carries zero correction bytes and
      // state 'none'; the only trace of the day is its status
      // event (the reconciliation row: date, verdict inputs,
      // observed value).
      return {
        ...planned, kind: "enforce", ...split.full,
        billedUploadBytes: split.base.billedUploadBytes,
        billedDownloadBytes: split.base.billedDownloadBytes,
        billedTotalBytes: split.base.billedTotalBytes,
        extraBytes: split.baseExtraBytes,
        correctionExtraBytes: 0,
        correctionState: "none",
        correctionVerification: "verified",
      };
    }
    // Frozen: the correction extra rides along as recorded
    // shadow, marked UNVERIFIED (0054) -- it stays out of the
    // verified shadow aggregate in the difference report until
    // reconciliation verifies the day. Pre-0054 the column is
    // absent and the row degrades to plain verified shadow,
    // exactly the pre-ruling behaviour.
    return {
      ...planned, kind: "enforce", ...split.full,
      billedUploadBytes: split.base.billedUploadBytes,
      billedDownloadBytes: split.base.billedDownloadBytes,
      billedTotalBytes: split.base.billedTotalBytes,
      extraBytes: split.baseExtraBytes,
      correctionVerification: "unverified",
    };
  }
  return { ...planned, kind: "shadow", ...split.full };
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

// Layer-split insert (migration 0051 columns). Used only when
// slopeLedgerLayerSplitSupported() probed the columns present;
// the legacy insert above stays for the pre-0051 window.
export const SLOPE_LEDGER_INSERT_SQL_V2 =
  `INSERT INTO platform_slope_billing_ledger(id,sample_id,account_id,
     entitlement_id,channel_ref,node_ref,kind,raw_upload_bytes,
     raw_download_bytes,raw_total_bytes,multiplier,multiplier_source,
     billed_total_bytes,extra_bytes,base_extra_bytes,
     correction_extra_bytes,correction_state,cycle_started_at,
     observed_at,reversal_of,reason,created_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?)
   ON CONFLICT(sample_id) WHERE sample_id IS NOT NULL DO NOTHING`;

export function slopeLedgerInsertArgsV2(row, createdAt) {
  return [
    row.id, row.sampleId, row.accountId, row.entitlementId,
    row.channelRef, row.nodeRef, row.kind, row.rawUploadBytes,
    row.rawDownloadBytes, row.rawTotalBytes, row.multiplier,
    row.multiplierSource, row.billedTotalBytes, row.extraBytes,
    row.baseExtraBytes ?? 0, row.correctionExtraBytes ?? 0,
    row.correctionState ?? "none",
    row.cycleStartedAt, row.observedAt, createdAt,
  ];
}

// Verification insert (migration 0054 column). Used only when
// slopeLedgerVerificationSupported() probed the column present;
// the V2 insert above stays for the pre-0054 window, where a
// frozen row's shadow degrades to plain verified shadow.
export const SLOPE_LEDGER_INSERT_SQL_V3 =
  `INSERT INTO platform_slope_billing_ledger(id,sample_id,account_id,
     entitlement_id,channel_ref,node_ref,kind,raw_upload_bytes,
     raw_download_bytes,raw_total_bytes,multiplier,multiplier_source,
     billed_total_bytes,extra_bytes,base_extra_bytes,
     correction_extra_bytes,correction_state,correction_verification,
     cycle_started_at,observed_at,reversal_of,reason,created_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?)
   ON CONFLICT(sample_id) WHERE sample_id IS NOT NULL DO NOTHING`;

export function slopeLedgerInsertArgsV3(row, createdAt) {
  return [
    row.id, row.sampleId, row.accountId, row.entitlementId,
    row.channelRef, row.nodeRef, row.kind, row.rawUploadBytes,
    row.rawDownloadBytes, row.rawTotalBytes, row.multiplier,
    row.multiplierSource, row.billedTotalBytes, row.extraBytes,
    row.baseExtraBytes ?? 0, row.correctionExtraBytes ?? 0,
    row.correctionState ?? "none",
    row.correctionVerification ?? "verified",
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
  layerSplitKnown = false;
  layerSplitCheckedAt = 0;
  verificationKnown = false;
  verificationCheckedAt = 0;
}

// Layer-split column probe (migration 0051), same caching
// pattern as the table probe: positive forever, negative for
// 60s so a Worker deployed before 0051 self-heals once the
// migration lands. While unsupported, planning falls back to
// the legacy whole-row behaviour (invariant 5).
let layerSplitKnown = false;
let layerSplitCheckedAt = 0;
export async function slopeLedgerLayerSplitSupported(db) {
  if (!db) return false;
  if (layerSplitKnown) return true;
  const now = Date.now();
  if (now - layerSplitCheckedAt < 60_000) return false;
  layerSplitCheckedAt = now;
  try {
    const row = await db.prepare(
      `SELECT sql FROM sqlite_master
        WHERE type='table' AND name='platform_slope_billing_ledger'`,
    ).first();
    layerSplitKnown = Boolean(
      row?.sql && row.sql.includes("correction_state"));
  } catch {
    layerSplitKnown = false;
  }
  return layerSplitKnown;
}

// Verification column probe (migration 0054), same caching
// pattern: positive forever, negative for 60s so a Worker
// deployed before 0054 self-heals once the migration lands.
// While unsupported, frozen correction shadow degrades to
// plain verified shadow (the pre-ruling behaviour) and the
// report counts every shadow byte as verified, as before.
let verificationKnown = false;
let verificationCheckedAt = 0;
export async function slopeLedgerVerificationSupported(db) {
  if (!db) return false;
  if (verificationKnown) return true;
  const now = Date.now();
  if (now - verificationCheckedAt < 60_000) return false;
  verificationCheckedAt = now;
  try {
    const row = await db.prepare(
      `SELECT sql FROM sqlite_master
        WHERE type='table' AND name='platform_slope_billing_ledger'`,
    ).first();
    verificationKnown = Boolean(
      row?.sql && row.sql.includes("correction_verification"));
  } catch {
    verificationKnown = false;
  }
  return verificationKnown;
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
  const splitSupported = await slopeLedgerLayerSplitSupported(db);
  const verificationSupported = splitSupported
    && await slopeLedgerVerificationSupported(db);
  let written = 0;
  for (const row of rows) {
    const reversalId = `slope_rev_${row.id.replace(/^slope_/, "")}`;
    let result;
    if (splitSupported) {
      // Layer-faithful reversal: the base extra always nets
      // back; the correction extra nets back only when it was
      // really billed (correction_state='enforced') -- a
      // shadowed correction was never charged, so reversing it
      // would fabricate a credit. Pre-0051 rows carry the
      // default 0/'none' attribution and reverse on extra_bytes
      // alone, exactly as before. Post-0054 the reversal row
      // also carries the original's correction_verification,
      // so a reversed frozen day keeps its unverified marker
      // (its correction bytes are 0 here either way).
      const correctionEnforced = row.correction_state === "enforced";
      result = await db.prepare(verificationSupported
        ? `INSERT INTO platform_slope_billing_ledger(id,sample_id,
             account_id,entitlement_id,channel_ref,node_ref,kind,
             raw_upload_bytes,raw_download_bytes,raw_total_bytes,
             multiplier,multiplier_source,billed_total_bytes,extra_bytes,
             base_extra_bytes,correction_extra_bytes,correction_state,
             correction_verification,
             cycle_started_at,observed_at,reversal_of,reason,created_at)
           VALUES(?,NULL,?,?,?,?, 'reversal',0,0,0,?,?,0,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO NOTHING`
        : `INSERT INTO platform_slope_billing_ledger(id,sample_id,
             account_id,entitlement_id,channel_ref,node_ref,kind,
             raw_upload_bytes,raw_download_bytes,raw_total_bytes,
             multiplier,multiplier_source,billed_total_bytes,extra_bytes,
             base_extra_bytes,correction_extra_bytes,correction_state,
             cycle_started_at,observed_at,reversal_of,reason,created_at)
           VALUES(?,NULL,?,?,?,?, 'reversal',0,0,0,?,?,0,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO NOTHING`,
      ).bind(
        reversalId, row.account_id, row.entitlement_id, row.channel_ref,
        row.node_ref, row.multiplier, row.multiplier_source,
        -Number(row.extra_bytes || 0),
        -Number(row.base_extra_bytes || 0),
        correctionEnforced
          ? -Number(row.correction_extra_bytes || 0) : 0,
        row.correction_state ?? "none",
        ...(verificationSupported
          ? [row.correction_verification ?? "verified"] : []),
        row.cycle_started_at, row.observed_at, row.id,
        String(reason).slice(0, 200), now,
      ).run();
    } else {
      result = await db.prepare(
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
    }
    written += Number(result?.meta?.changes ?? 0);
  }
  return written;
}

// Frozen correction shadow lifecycle (0054, Yi ruling
// 2027-01-01). Scope is one node + one Beijing ledger day
// (date(observed_at, '+8 hours') -- the difference report's
// day key). Callers are responsible for authorization, exactly
// like reverseSlopeBillingRows: the metering evaluator calls
// verify when a day's reconciliation lands green/yellow (the
// day has been reconciled and judged sound), and void is an
// operator decision for a day that can never be verified.
// Both return the number of rows flipped; both are no-ops
// pre-0054 (probe), so deploy order cannot strand shadow in
// the wrong bucket.
export async function verifySlopeCorrectionShadow(db, {
  nodeRef, beijingDay,
} = {}) {
  if (!db || !nodeRef || !beijingDay) return 0;
  if (!await slopeLedgerVerificationSupported(db)) return 0;
  const result = await db.prepare(
    `UPDATE platform_slope_billing_ledger
        SET correction_verification = 'verified'
      WHERE node_ref = ? AND date(observed_at, '+8 hours') = ?
        AND correction_state = 'shadow'
        AND correction_verification = 'unverified'`,
  ).bind(nodeRef, beijingDay).run();
  return Number(result?.meta?.changes ?? 0);
}

// Write off a frozen day's unverified correction shadow the
// way a red day is treated: the shadow bytes are voided
// (zeroed, so no reader can count them even if it ignores the
// marker) and the row itself is kept -- only the day's status
// event (its reconciliation row) and the base-layer billing
// record remain.
export async function voidSlopeCorrectionShadow(db, {
  nodeRef, beijingDay,
} = {}) {
  if (!db || !nodeRef || !beijingDay) return 0;
  if (!await slopeLedgerVerificationSupported(db)) return 0;
  const result = await db.prepare(
    `UPDATE platform_slope_billing_ledger
        SET correction_verification = 'void',
            correction_extra_bytes = 0
      WHERE node_ref = ? AND date(observed_at, '+8 hours') = ?
        AND correction_state = 'shadow'
        AND correction_verification = 'unverified'`,
  ).bind(nodeRef, beijingDay).run();
  return Number(result?.meta?.changes ?? 0);
}

// User-visible disclosure (套餐页/用量页口径). The coefficient is
// always shown with its effective state: shadow/off must say
// plainly that deduction is still 1.0, so publishing the number
// early for transparency never reads as already-charging.
export function slopeBillingDisclosure({
  config, multiplier, multiplierEnforceable = true,
  controlStatus = null, accountId,
} = {}) {
  const hasMultiplier = multiplier !== null && multiplier !== undefined
    && Number.isFinite(Number(multiplier));
  // No fresh green/yellow control value -> the correction
  // layer does not bill, so disclosure must not claim the full
  // coefficient is in effect.
  const applies = slopeEnforceApplies(config, accountId)
    && hasMultiplier && multiplierEnforceable === true;
  // Red/frozen (layer split, 2027-01-01): the full coefficient
  // is paused, but the base layer at the anchor keeps billing
  // for enforce-eligible accounts -- disclosure says exactly
  // that instead of the old blanket "not in effect / x1.00".
  // Only when the control sits above the anchor is there a
  // correction layer to freeze; at/below the anchor a paused
  // row bills at the control itself, and claiming "base x1.50
  // in effect" would overstate the actual deduction.
  const baseApplies = !applies
    && slopeEnforceApplies(config, accountId) && hasMultiplier
    && Number(multiplier) > COST_MULTIPLIER_TARGET
    && (controlStatus === "red" || controlStatus === "frozen");
  const shown = hasMultiplier
    ? quantizeSlopeMultiplier(multiplier) : COST_MULTIPLIER_TARGET;
  const coef = formatSlopeMultiplier(shown);
  const anchor = formatSlopeMultiplier(COST_MULTIPLIER_TARGET);
  if (baseApplies) {
    return {
      billing_multiplier: shown,
      billing_multiplier_applies: false,
      billing_multiplier_base_applies: true,
      billing_multiplier_mode: config?.mode ?? "off",
      billing_multiplier_label_zh:
        `流量系数 ×${coef}（修正已冻结，基础 ×${anchor} 生效中）`,
      billing_multiplier_label_en:
        `Traffic coefficient ×${coef} (correction frozen; base ×${anchor} in effect)`,
      billing_multiplier_notice_zh:
        `当前套餐流量按基础系数 ×${anchor} 计入额度；控制系数 `
        + `×${coef} 高于基础的部分（修正层）已冻结、暂不加计，`
        + "待对账回到黄档以内后自动恢复。已计入的流量不追溯重算。",
      billing_multiplier_notice_en:
        `Plan traffic currently counts at the base coefficient `
        + `×${anchor}; the part of the control coefficient ×${coef} `
        + "above the base (the correction layer) is frozen and not "
        + "accrued until reconciliation returns to the yellow band "
        + "or better. Already-counted traffic is never recalculated.",
    };
  }
  return {
    billing_multiplier: shown,
    billing_multiplier_applies: applies,
    billing_multiplier_base_applies: false,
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
    // Layer split (0051): false pre-migration, when the split
    // fields below are null rather than measured.
    layer_split: false,
    // Shadow verification (0054): false pre-migration, when
    // every shadow byte counts as verified (the pre-ruling
    // behaviour) and the unverified field below is null.
    shadow_verification: false,
    days: [],
    totals: null,
  };
  if (!db) return base;
  let rows;
  let layerSplit = false;
  let verificationSupported = false;
  try {
    layerSplit = await slopeLedgerLayerSplitSupported(db);
    verificationSupported = layerSplit
      && await slopeLedgerVerificationSupported(db);
    const since = new Date(
      Date.parse(generatedAt) - days * 86_400_000).toISOString();
    // Post-0054 the shadow aggregate counts VERIFIED shadow
    // only; unverified frozen shadow is summed separately and
    // never enters it (Yi ruling 2027-01-01). Pre-0054 the
    // legacy expression keeps every shadow byte in the
    // aggregate, exactly as before the ruling.
    const shadowColumns = verificationSupported
      ? `COALESCE(SUM(CASE WHEN correction_state='shadow'
           AND correction_verification='verified'
           THEN correction_extra_bytes ELSE 0 END),0)
           AS correction_shadow_bytes,
         COALESCE(SUM(CASE WHEN correction_state='shadow'
           AND correction_verification='unverified'
           THEN correction_extra_bytes ELSE 0 END),0)
           AS correction_shadow_unverified_bytes`
      : `COALESCE(SUM(CASE WHEN correction_state='shadow'
           THEN correction_extra_bytes ELSE 0 END),0)
           AS correction_shadow_bytes`;
    const splitColumns = layerSplit
      ? `, COALESCE(SUM(base_extra_bytes),0) AS base_extra_bytes,
         COALESCE(SUM(correction_extra_bytes),0)
           AS correction_extra_bytes,
         ${shadowColumns}`
      : "";
    rows = (await db.prepare(
      `SELECT date(observed_at, '+8 hours') AS beijing_day, kind,
              COUNT(*) AS samples,
              COUNT(DISTINCT account_id) AS accounts,
              COALESCE(SUM(raw_total_bytes),0) AS raw_bytes,
              COALESCE(SUM(billed_total_bytes),0) AS billed_bytes,
              COALESCE(SUM(extra_bytes),0) AS extra_bytes,
              AVG(multiplier) AS avg_multiplier
              ${splitColumns}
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
    // Layer attribution (0051): base extra really billed /
    // counted, correction extra split into billed vs shadowed.
    // The frozen-period correction lives ONLY in the shadow
    // fields -- it is not part of extra_gb and never enters
    // the enforced cumulative gap D. Post-0054,
    // correction_shadow_gb counts verified shadow only;
    // unverified frozen shadow sits in
    // correction_shadow_unverified_gb until reconciliation
    // verifies the day, and red days record no shadow at all.
    base_extra_gb: layerSplit ? gb(row.base_extra_bytes) : null,
    correction_extra_gb: layerSplit
      ? gb(row.correction_extra_bytes) : null,
    correction_shadow_gb: layerSplit
      ? gb(row.correction_shadow_bytes) : null,
    correction_shadow_unverified_gb: verificationSupported
      ? gb(row.correction_shadow_unverified_bytes) : null,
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
      base_extra_gb: layerSplit
        ? subset.reduce((s, r) => s + r.base_extra_gb, 0) : null,
      correction_extra_gb: layerSplit
        ? subset.reduce((s, r) => s + r.correction_extra_gb, 0)
        : null,
      correction_shadow_gb: layerSplit
        ? subset.reduce((s, r) => s + r.correction_shadow_gb, 0)
        : null,
      correction_shadow_unverified_gb: verificationSupported
        ? subset.reduce(
          (s, r) => s + r.correction_shadow_unverified_gb, 0)
        : null,
    };
  }
  return {
    ...base,
    layer_split: layerSplit,
    shadow_verification: verificationSupported,
    status: dayRows.length ? "collected" : "empty",
    days: dayRows,
    totals,
  };
}
