// Anchor raise 1.20 -> 1.50 / clamp ceiling 1.40 -> 1.55
// (Yi ruling 2027-01-01 23:23 PST, plan a). Targeted coverage
// for the raise itself:
//   - the TARGET < MAX invariant (anchor above the ceiling
//     makes the base layer compute null and stops slope
//     billing entirely -- the trap that forced the two
//     constants to move in the same change);
//   - the base layer bills at the new 1.50 anchor;
//   - 1.55 is admitted and anything above it is rejected at
//     all three clamp sites (evaluator step, read path,
//     billing math);
//   - plan-a semantics: no pinning mechanism -- at the
//     observed ~1.39 the control law suggests ~1.45 and the
//     control value climbs there on the +0.02/day slope; the
//     value that bills 1.50 from deploy day is the BASE layer.
import test from "node:test";
import assert from "node:assert/strict";
import {
  COST_MULTIPLIER_MAX, COST_MULTIPLIER_MIN, COST_MULTIPLIER_TARGET,
  costMultiplierStep,
} from "../src/cost-multiplier.mjs";
import {
  computeSlopeBilling, computeSlopeBillingSplit,
  latestControlMultiplier,
} from "../src/slope-billing.mjs";

const GB = 1_000_000_000;

test("constants: anchor 1.50, ceiling 1.55, floor 1.05, TARGET < MAX",
  () => {
    assert.equal(COST_MULTIPLIER_TARGET, 1.50);
    assert.equal(COST_MULTIPLIER_MAX, 1.55);
    assert.equal(COST_MULTIPLIER_MIN, 1.05);
    // The invariant whose violation stops billing: the base
    // layer computes at TARGET inside computeSlopeBilling,
    // which rejects any multiplier above MAX.
    assert.ok(COST_MULTIPLIER_TARGET < COST_MULTIPLIER_MAX);
    assert.ok(COST_MULTIPLIER_TARGET > COST_MULTIPLIER_MIN);
  });

test("base layer at the new anchor computes and bills x1.50", () => {
  const atAnchor = computeSlopeBilling({
    rawUploadBytes: 100, rawDownloadBytes: 200,
    multiplier: COST_MULTIPLIER_TARGET,
  });
  assert.ok(atAnchor, "base layer must not compute null");
  assert.equal(atAnchor.extraBytes, 150);
  // A control above the anchor splits into base x1.50 plus a
  // positive correction remainder.
  const split = computeSlopeBillingSplit({
    rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.52,
  });
  assert.equal(split.base.billedTotalBytes, 450);
  assert.equal(split.baseExtraBytes, 150);
  assert.equal(split.correctionExtraBytes, 6);
  // At the anchor exactly there is no correction layer.
  const at = computeSlopeBillingSplit({
    rawUploadBytes: 100, rawDownloadBytes: 200,
    multiplier: COST_MULTIPLIER_TARGET,
  });
  assert.equal(at.correctionExtraBytes, 0);
  assert.equal(at.baseExtraBytes, at.full.extraBytes);
});

test("billing math: 1.55 admitted, above 1.55 rejected", () => {
  const atCeiling = computeSlopeBilling({
    rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.55,
  });
  assert.ok(atCeiling);
  assert.equal(atCeiling.extraBytes, 165);
  assert.equal(computeSlopeBilling({
    rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.551,
  }), null);
  assert.equal(computeSlopeBilling({
    rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.56,
  }), null);
  assert.equal(computeSlopeBillingSplit({
    rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.56,
  }), null);
});

function fakeControlDb(controlValue) {
  return {
    prepare() {
      return {
        bind() {
          return {
            first: async () => ({
              cost_multiplier_control: controlValue,
              multiplier_status: "yellow",
              beijing_day: "2026-12-31",
            }),
          };
        },
      };
    },
  };
}

test("read path: stored control at 1.55 accepted, above rejected",
  async () => {
    const at = await latestControlMultiplier(
      fakeControlDb(1.55), "node-vultr-jp-01",
      "2027-01-01T04:00:00.000Z");
    assert.ok(at);
    assert.equal(at.multiplier, 1.55);
    // An out-of-band stored value is refused (billing falls
    // back to the anchor) rather than billed on garbage.
    const above = await latestControlMultiplier(
      fakeControlDb(1.56), "node-vultr-jp-01",
      "2027-01-01T04:00:00.000Z");
    assert.equal(above, null);
  });

test("evaluator step: control never exceeds the 1.55 ceiling", () => {
  const r = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 160 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 160 * GB,
    previousControl: 1.54, previousGapBytes: 50 * GB,
  });
  assert.ok(r.costMultiplierControl <= 1.55,
    `control must clamp at 1.55, got ${r.costMultiplierControl}`);
  const atCeiling = costMultiplierStep({
    userBytes: 100 * GB, exitBytes: 160 * GB,
    windowUserBytes: 100 * GB, windowExitBytes: 160 * GB,
    previousControl: 1.55, previousGapBytes: 50 * GB,
  });
  assert.ok(atCeiling.costMultiplierControl <= 1.55);
});

test("plan a: at observed ~1.39 the law suggests ~1.45, not 1.500",
  () => {
    // D-neutral day (the seeded gap exactly offsets today's
    // delta at yesterday's 1.20 control): the suggestion is
    // the anchor plus the clamped proportional term,
    // 1.50 + clamp(0.5 x (1.39 - 1.50), +/-0.05) = 1.45, and
    // the control value only climbs one slope step from
    // 1.20 -- it is NOT pinned to 1.500. The 1.50 billing
    // comes from the base layer (see the split test above).
    const r = costMultiplierStep({
      userBytes: 100 * GB, exitBytes: 139 * GB,
      windowUserBytes: 100 * GB, windowExitBytes: 139 * GB,
      previousControl: 1.20, previousGapBytes: -19 * GB,
    });
    assert.equal(r.costMultiplierTarget, 1.50);
    assert.ok(Math.abs(r.costMultiplierSuggested - 1.45) < 1e-9,
      `suggested should be 1.45, got ${r.costMultiplierSuggested}`);
    assert.ok(Math.abs(r.costMultiplierControl - 1.22) < 1e-9,
      `control climbs +0.02/day only, got ${r.costMultiplierControl}`);
    // Deviation 0.11 is red: the correction layer pauses and
    // only the base layer (x1.50) bills under enforce.
    assert.equal(r.multiplierStatus, "red");
  });
