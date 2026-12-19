import assert from "node:assert/strict";
import test from "node:test";

import {
  isQuotaRolloverManagedBinding,
  usageCycleForBinding,
  usageCycleFiltersForBinding
} from "../../shared/domain/billing/usage-billing-cycle.mjs";

test("a single 30-day Coins entitlement stays in one fixed-duration quota cycle across February", () => {
  const binding = {
    plan: "offerv_plan_30d_50gb_monthly_v1",
    validFrom: "2026-01-31T00:00:00.000Z",
    validUntil: "2026-03-02T00:00:00.000Z"
  };

  assert.deepEqual(usageCycleForBinding(binding, "2026-03-01T00:00:00.000Z"), {
    startedAt: "2026-01-31T00:00:00.000Z",
    endedAt: "2026-03-02T00:00:00.000Z",
    cadence: "fixed_30_days"
  });
  assert.deepEqual(usageCycleFiltersForBinding(binding, "2026-03-01T00:00:00.000Z"), {
    observedFrom: "2026-01-31T00:00:00.000Z",
    observedTo: "2026-03-02T00:00:00.000Z"
  });
});

test("versioned 30-day Coins plans start a second quota cycle at exactly validFrom plus 30 days", () => {
  for (const plan of [
    "offerv_plan_30d_50gb_monthly_v1",
    "offerv_plan_30d_100gb_monthly_v1"
  ]) {
    assert.deepEqual(usageCycleForBinding({
      plan,
      validFrom: "2026-01-31T00:00:00.000Z",
      validUntil: "2026-04-01T00:00:00.000Z"
    }, "2026-03-02T00:00:00.000Z"), {
      startedAt: "2026-03-02T00:00:00.000Z",
      endedAt: "2026-04-01T00:00:00.000Z",
      cadence: "fixed_30_days"
    });
  }
});

test("the final 30-day Coins quota cycle is capped by validUntil", () => {
  assert.deepEqual(usageCycleForBinding({
    plan: "offerv_plan_30d_100gb_monthly_v1",
    validFrom: "2026-01-31T00:00:00.000Z",
    validUntil: "2026-03-15T12:00:00.000Z"
  }, "2026-03-10T00:00:00.000Z"), {
    startedAt: "2026-03-02T00:00:00.000Z",
    endedAt: "2026-03-15T12:00:00.000Z",
    cadence: "fixed_30_days"
  });
});

test("only immutable Coins offers with defined replenishment semantics are rollover managed", () => {
  for (const plan of [
    "offerv_plan_30d_50gb_monthly_v1",
    "offerv_plan_30d_100gb_monthly_v1",
    "offerv_plan_365d_200gb_monthly_v1"
  ]) {
    assert.equal(isQuotaRolloverManagedBinding({ plan }), true, plan);
  }
  for (const plan of ["trial", "monthly", "yearly", "future_plan_not_reviewed"]) {
    assert.equal(isQuotaRolloverManagedBinding({ plan }), false, plan);
  }
});

test("default-off deployment preserves legacy trial and monthly anniversary behavior", () => {
  for (const plan of ["trial", "monthly"]) {
    assert.deepEqual(usageCycleForBinding({
      plan,
      validFrom: "2026-02-01T00:00:00.000Z",
      validUntil: "2026-03-03T00:00:00.000Z"
    }, "2026-03-02T00:00:00.000Z"), {
      startedAt: "2026-03-01T00:00:00.000Z",
      endedAt: "2026-03-03T00:00:00.000Z",
      cadence: "monthly_anniversary"
    });
  }
});

test("annual entitlements reset quota at monthly anniversaries", () => {
  for (const plan of ["yearly", "offerv_plan_365d_200gb_monthly_v1"]) {
    assert.deepEqual(usageCycleForBinding({
      plan,
      validFrom: "2026-01-31T00:00:00.000Z",
      validUntil: "2027-01-31T00:00:00.000Z"
    }, "2026-03-01T00:00:00.000Z"), {
      startedAt: "2026-02-28T00:00:00.000Z",
      endedAt: "2026-03-31T00:00:00.000Z",
      cadence: "monthly_anniversary"
    });
  }
});

test("versioned data packs retain one lifetime quota across monthly anniversaries", () => {
  for (const plan of [
    "offerv_pack_100gb_v1",
    "offerv_pack_200gb_v1",
    "offerv_pack_500gb_v1"
  ]) {
    const binding = {
      plan,
      validFrom: "2026-01-31T00:00:00.000Z",
      validUntil: "9999-12-31T23:59:59.999Z"
    };
    assert.deepEqual(usageCycleForBinding(binding, "2026-03-01T00:00:00.000Z"), {
      startedAt: binding.validFrom,
      endedAt: binding.validUntil,
      cadence: "lifetime"
    });
    assert.deepEqual(usageCycleFiltersForBinding(binding, "2026-09-01T00:00:00.000Z"), {
      observedFrom: binding.validFrom,
      observedTo: binding.validUntil
    });
    assert.equal(isQuotaRolloverManagedBinding(binding), false);
  }
});

test("default-off deployment preserves existing monthly anniversary handling for unknown plans", () => {
  assert.deepEqual(usageCycleForBinding({
    plan: "future_plan_not_reviewed",
    validFrom: "2026-01-01T00:00:00.000Z",
    validUntil: "2027-01-01T00:00:00.000Z"
  }, "2026-08-01T00:00:00.000Z"), {
    startedAt: "2026-08-01T00:00:00.000Z",
    endedAt: "2026-09-01T00:00:00.000Z",
    cadence: "monthly_anniversary"
  });
});

test("rollup cycle baseline: monthly refresh without deleting cumulative history", async () => {
  const { cycleUsageFromRollup, rollupCycleBaselineForWrite } = await import(
    "../../shared/domain/billing/usage-billing-cycle.mjs");
  const binding = {
    plan: "yearly",
    validFrom: "2026-09-05T00:00:00.000Z",
    validUntil: "2027-09-05T00:00:00.000Z"
  };
  const legacy = { upload_bytes: 40, download_bytes: 60, total_bytes: 100, cycle_started_at: null };
  // Legacy row in the migration cycle keeps the cumulative view.
  assert.deepEqual(cycleUsageFromRollup(legacy, binding, "2026-12-09T00:00:00.000Z"),
    { uploadBytes: 40, downloadBytes: 60, totalBytes: 100 });
  const init = rollupCycleBaselineForWrite(legacy, binding, "2026-12-09T00:00:00.000Z");
  assert.equal(init.cycleStartedAt, "2026-12-05T00:00:00.000Z");
  assert.equal(init.baselineTotalBytes, 0);
  // First write of the next cycle snapshots the cumulative baseline.
  const stored = { ...legacy, cycle_started_at: init.cycleStartedAt,
    cycle_baseline_upload_bytes: 0, cycle_baseline_download_bytes: 0,
    cycle_baseline_total_bytes: 0 };
  const rolled = rollupCycleBaselineForWrite(stored, binding, "2027-01-06T00:00:00.000Z");
  assert.equal(rolled.cycleStartedAt, "2027-01-05T00:00:00.000Z");
  assert.equal(rolled.baselineTotalBytes, 100);
  const after = { upload_bytes: 45, download_bytes: 70, total_bytes: 115,
    cycle_started_at: rolled.cycleStartedAt,
    cycle_baseline_upload_bytes: rolled.baselineUploadBytes,
    cycle_baseline_download_bytes: rolled.baselineDownloadBytes,
    cycle_baseline_total_bytes: rolled.baselineTotalBytes };
  assert.deepEqual(cycleUsageFromRollup(after, binding, "2027-01-06T00:00:00.000Z"),
    { uploadBytes: 5, downloadBytes: 10, totalBytes: 15 });
  // No sample since the boundary: current-cycle usage reads zero.
  assert.deepEqual(cycleUsageFromRollup(stored, binding, "2027-01-06T00:00:00.000Z"),
    { uploadBytes: 0, downloadBytes: 0, totalBytes: 0 });
});

test("display isolation: legacy rollup cycle usage is unknown, not cumulative", async () => {
  const { displayCycleUsageFromRollup } = await import(
    "../../shared/domain/billing/usage-billing-cycle.mjs");
  const binding = {
    plan: "yearly",
    validFrom: "2026-09-05T00:00:00.000Z",
    validUntil: "2027-09-05T00:00:00.000Z"
  };
  const at = "2026-12-19T00:00:00.000Z";
  // Legacy row (no baseline) with historical cumulative: known cycle
  // bytes are zero, flagged unknown, history reported separately.
  assert.deepEqual(displayCycleUsageFromRollup(
    { upload_bytes: 40, download_bytes: 60, total_bytes: 100, cycle_started_at: null },
    binding, at),
    { uploadBytes: 0, downloadBytes: 0, totalBytes: 0,
      cycleUnknown: true, legacyHistoryBytes: 100 });
  // Legacy zero-usage row: plain zero, nothing unknown or annotated.
  assert.deepEqual(displayCycleUsageFromRollup(
    { upload_bytes: 0, download_bytes: 0, total_bytes: 0, cycle_started_at: null },
    binding, at),
    { uploadBytes: 0, downloadBytes: 0, totalBytes: 0,
      cycleUnknown: false, legacyHistoryBytes: 0 });
  // Row with a baseline in the current cycle: unchanged cycle math,
  // never flagged legacy.
  assert.deepEqual(displayCycleUsageFromRollup(
    { upload_bytes: 45, download_bytes: 70, total_bytes: 115,
      cycle_started_at: "2026-12-05T00:00:00.000Z",
      cycle_baseline_upload_bytes: 40, cycle_baseline_download_bytes: 60,
      cycle_baseline_total_bytes: 100 },
    binding, at),
    { uploadBytes: 5, downloadBytes: 10, totalBytes: 15,
      cycleUnknown: false, legacyHistoryBytes: 0 });
  // Stale baseline (no sample since boundary): zero, not legacy.
  assert.deepEqual(displayCycleUsageFromRollup(
    { upload_bytes: 40, download_bytes: 60, total_bytes: 100,
      cycle_started_at: "2026-11-05T00:00:00.000Z",
      cycle_baseline_upload_bytes: 0, cycle_baseline_download_bytes: 0,
      cycle_baseline_total_bytes: 0 },
    binding, at),
    { uploadBytes: 0, downloadBytes: 0, totalBytes: 0,
      cycleUnknown: false, legacyHistoryBytes: 0 });
});
