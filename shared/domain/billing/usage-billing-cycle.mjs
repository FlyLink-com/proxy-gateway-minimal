function dateFromIso(value) {
  const date = new Date(String(value || ""));
  return Number.isNaN(date.getTime()) ? null : date;
}

function addUtcMonthsClamped(anchor, months) {
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth() + months;
  const day = anchor.getUTCDate();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(
    year,
    month,
    Math.min(day, lastDay),
    anchor.getUTCHours(),
    anchor.getUTCMinutes(),
    anchor.getUTCSeconds(),
    anchor.getUTCMilliseconds()
  ));
}

const FIXED_30_DAY_PLANS = new Set([
  "offerv_plan_30d_50gb_monthly_v1",
  "offerv_plan_30d_100gb_monthly_v1"
]);
const FIXED_30_DAY_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const ROLLOVER_MANAGED_PLANS = new Set([
  "offerv_plan_30d_50gb_monthly_v1",
  "offerv_plan_30d_100gb_monthly_v1",
  "offerv_plan_365d_200gb_monthly_v1"
]);
// These immutable offer versions consume one quota for the entire resource
// lifetime. A page refresh or calendar boundary must never replenish them.
const LIFETIME_DATA_PACK_GB = new Map([
  ["offerv_pack_100gb_v1", 100],
  ["offerv_pack_200gb_v1", 200],
  ["offerv_pack_500gb_v1", 500]
]);

// Runtime tenants still require an ISO expiry. This is a technical horizon,
// never a customer-facing commercial expiration for a data pack.
export const DATA_PACK_TECHNICAL_VALID_UNTIL = "9999-12-31T23:59:59.999Z";

export function isLifetimeDataPackBinding(binding) {
  return LIFETIME_DATA_PACK_GB.has(String(binding?.plan || "").trim());
}

export function lifetimeDataPackQuotaBytesFor(binding) {
  const gigabytes = LIFETIME_DATA_PACK_GB.get(String(binding?.plan || "").trim());
  return gigabytes === undefined ? null : gigabytes * 1024 ** 3;
}

export function isQuotaRolloverManagedBinding(binding) {
  return ROLLOVER_MANAGED_PLANS.has(String(binding?.plan || "").trim());
}

export function monthlyUsageCycleFor({ validFrom, validUntil, at } = {}) {
  const anchor = dateFromIso(validFrom);
  const observed = dateFromIso(at);
  if (!anchor || !observed) {
    return null;
  }
  const entitlementEnd = dateFromIso(validUntil);
  const effectiveAt = entitlementEnd && observed >= entitlementEnd
    ? new Date(entitlementEnd.getTime() - 1)
    : observed;
  let cycleIndex = 0;
  for (let index = 1; index <= 600; index += 1) {
    const next = addUtcMonthsClamped(anchor, index);
    if (next > effectiveAt) {
      break;
    }
    cycleIndex = index;
  }
  const cycleStart = addUtcMonthsClamped(anchor, cycleIndex);
  let cycleEnd = addUtcMonthsClamped(anchor, cycleIndex + 1);
  if (entitlementEnd && entitlementEnd < cycleEnd) {
    cycleEnd = entitlementEnd;
  }
  if (cycleEnd <= cycleStart) {
    return null;
  }
  return {
    startedAt: cycleStart.toISOString(),
    endedAt: cycleEnd.toISOString()
  };
}

export function usageCycleForBinding(binding, at) {
  // Admin-generated links carry a single traffic quota for the whole
  // validity window: usage never refreshes at a monthly boundary.
  if (String(binding?.plan || "").trim() === "admin_generated_link"
      || isLifetimeDataPackBinding(binding)) {
    const startedAt = dateFromIso(binding?.validFrom);
    const endedAt = dateFromIso(binding?.validUntil);
    const observedAt = dateFromIso(at);
    if (!startedAt || !endedAt || !observedAt || endedAt <= startedAt) {
      return null;
    }
    return {
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      cadence: "lifetime"
    };
  }
  if (FIXED_30_DAY_PLANS.has(String(binding?.plan || "").trim())) {
    const anchor = dateFromIso(binding?.validFrom);
    const entitlementEnd = dateFromIso(binding?.validUntil);
    const observedAt = dateFromIso(at);
    if (!anchor || !entitlementEnd || !observedAt || entitlementEnd <= anchor) {
      return null;
    }
    const effectiveAt = observedAt >= entitlementEnd
      ? new Date(entitlementEnd.getTime() - 1)
      : observedAt;
    const elapsedMs = Math.max(0, effectiveAt.getTime() - anchor.getTime());
    const cycleIndex = Math.floor(elapsedMs / FIXED_30_DAY_DURATION_MS);
    const startedAt = new Date(anchor.getTime() + cycleIndex * FIXED_30_DAY_DURATION_MS);
    const uncappedEnd = new Date(startedAt.getTime() + FIXED_30_DAY_DURATION_MS);
    const endedAt = uncappedEnd < entitlementEnd ? uncappedEnd : entitlementEnd;
    if (endedAt <= startedAt) {
      return null;
    }
    return {
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      cadence: "fixed_30_days"
    };
  }
  const cycle = monthlyUsageCycleFor({
    validFrom: binding?.validFrom,
    validUntil: binding?.validUntil,
    at
  });
  return cycle ? { ...cycle, cadence: "monthly_anniversary" } : null;
}

export function summarizeUsageSamples(samples = []) {
  return samples.reduce((totals, sample) => {
    const uploadBytes = nonNegativeNumber(sample?.uploadBytes);
    const downloadBytes = nonNegativeNumber(sample?.downloadBytes);
    const totalBytes = nonNegativeNumber(sample?.totalBytes ?? uploadBytes + downloadBytes);
    const observedAt = safeIso(sample?.observedAt);
    const updatedAt = safeIso(sample?.createdAt || sample?.observedAt);
    return {
      uploadBytes: totals.uploadBytes + uploadBytes,
      downloadBytes: totals.downloadBytes + downloadBytes,
      totalBytes: totals.totalBytes + totalBytes,
      lastObservedAt: latestIso(totals.lastObservedAt, observedAt),
      updatedAt: latestIso(totals.updatedAt, updatedAt),
      channelRefs: observedAt
        ? totals.channelRefs.add(String(sample?.channelRef || ""))
        : totals.channelRefs
    };
  }, {
    uploadBytes: 0,
    downloadBytes: 0,
    totalBytes: 0,
    lastObservedAt: null,
    updatedAt: null,
    channelRefs: new Set()
  });
}

export function usageCycleFiltersForBinding(binding, at) {
  const cycle = usageCycleForBinding(binding, at);
  if (!cycle) {
    return {};
  }
  return {
    observedFrom: cycle.startedAt,
    observedTo: cycle.endedAt
  };
}

function nonNegativeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function safeIso(value) {
  const date = dateFromIso(value);
  return date ? date.toISOString() : null;
}

function latestIso(left, right) {
  if (!right) return left || null;
  if (!left) return right;
  return right > left ? right : left;
}

// Rollup rows are cumulative for the credential lifetime; the monthly
// quota view subtracts the baseline snapshot taken when the current
// usage cycle began. Legacy rows (cycle_started_at null, migrated
// before baselines existed) keep the cumulative view for the cycle in
// progress at migration time; the metering write path initializes the
// baseline then, and rolls it at the next cycle boundary, so quota
// refreshes monthly from then on without deleting history. A stored
// cycle older than the current one means no sample has been recorded
// since the boundary (the write path rolls the baseline on the first
// sample of a new cycle), so current-cycle usage is zero.
export function cycleUsageFromRollup(row, binding, at) {
  const upload = nonNegativeNumber(row?.upload_bytes ?? row?.uploadBytes);
  const download = nonNegativeNumber(row?.download_bytes ?? row?.downloadBytes);
  const total = nonNegativeNumber(row?.total_bytes ?? row?.totalBytes ?? upload + download);
  const cycle = usageCycleForBinding(binding, at);
  const storedStart = row?.cycle_started_at ?? row?.cycleStartedAt ?? null;
  if (!cycle || !storedStart) {
    return { uploadBytes: upload, downloadBytes: download, totalBytes: total };
  }
  if (storedStart < cycle.startedAt) {
    return { uploadBytes: 0, downloadBytes: 0, totalBytes: 0 };
  }
  if (storedStart > cycle.startedAt) {
    return { uploadBytes: upload, downloadBytes: download, totalBytes: total };
  }
  return {
    uploadBytes: Math.max(0, upload - nonNegativeNumber(row?.cycle_baseline_upload_bytes)),
    downloadBytes: Math.max(0, download - nonNegativeNumber(row?.cycle_baseline_download_bytes)),
    totalBytes: Math.max(0, total - nonNegativeNumber(row?.cycle_baseline_total_bytes)),
  };
}

// Display-only isolation for legacy rollup rows (Yi 2026-12-19,
// option 1: isolate the display, never touch the data). A legacy row
// has no cycle baseline (cycle_started_at null, migrated before
// baselines existed), so its current-cycle usage is genuinely
// unknown: cycleUsageFromRollup falls back to the lifetime
// cumulative, which for pre-migration rows carries the ~89 TB
// historical over-count and must not read as this cycle's usage.
// Display surfaces use this helper instead: legacy rows contribute
// zero known cycle bytes, flag cycleUnknown, and report their
// cumulative separately as legacyHistoryBytes so the UI can annotate
// it as historical/abnormal instead of presenting it as current.
// A legacy row with zero cumulative is just zero usage (nothing
// unknown, nothing to annotate). Rows with a baseline are unchanged.
// Quota enforcement (quotaView) aggregates every rollup of the
// entitlement with this same helper, so enforcement and display
// share one caliber (2026-12-21: per-credential enforcement never
// suspended an entitlement whose channels summed over quota, and
// aggregating legacy cumulative would mass-suspend on the
// historical over-count).
export function displayCycleUsageFromRollup(row, binding, at) {
  const storedStart = row?.cycle_started_at ?? row?.cycleStartedAt ?? null;
  if (!storedStart) {
    const upload = nonNegativeNumber(row?.upload_bytes ?? row?.uploadBytes);
    const download = nonNegativeNumber(row?.download_bytes ?? row?.downloadBytes);
    const total = nonNegativeNumber(
      row?.total_bytes ?? row?.totalBytes ?? upload + download);
    return {
      uploadBytes: 0, downloadBytes: 0, totalBytes: 0,
      cycleUnknown: total > 0,
      legacyHistoryBytes: total,
    };
  }
  return {
    ...cycleUsageFromRollup(row, binding, at),
    cycleUnknown: false,
    legacyHistoryBytes: 0,
  };
}

// Baseline to store on the next metering write for this rollup row.
// Crossing a cycle boundary snapshots the pre-delta cumulative totals
// as the new baseline (the straddling collector interval, at most one
// collect period, counts into the new cycle). Legacy rows initialize
// with a zero baseline so the in-progress cycle keeps its cumulative
// view. Returns null when no cycle can be derived.
export function rollupCycleBaselineForWrite(row, binding, at) {
  const cycle = usageCycleForBinding(binding, at);
  if (!cycle) return null;
  const storedStart = row?.cycle_started_at ?? null;
  if (row && storedStart === cycle.startedAt) {
    return {
      cycleStartedAt: storedStart,
      baselineUploadBytes: nonNegativeNumber(row.cycle_baseline_upload_bytes),
      baselineDownloadBytes: nonNegativeNumber(row.cycle_baseline_download_bytes),
      baselineTotalBytes: nonNegativeNumber(row.cycle_baseline_total_bytes),
    };
  }
  if (row && storedStart && storedStart < cycle.startedAt) {
    return {
      cycleStartedAt: cycle.startedAt,
      baselineUploadBytes: nonNegativeNumber(row.upload_bytes),
      baselineDownloadBytes: nonNegativeNumber(row.download_bytes),
      baselineTotalBytes: nonNegativeNumber(row.total_bytes),
    };
  }
  return {
    cycleStartedAt: cycle.startedAt,
    baselineUploadBytes: 0,
    baselineDownloadBytes: 0,
    baselineTotalBytes: 0,
  };
}
