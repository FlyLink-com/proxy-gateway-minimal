// Dynamic cost multiplier (2026-12-31, Yi ruling; review P0/P1
// control-law hardening same day).
//
// Internal cost accounting ONLY: this never changes user quota
// deduction. Three distinct values, never conflated:
//   observed  m_obs = actual billed exit (NIC tx) / user ledger,
//             a measured fact;
//   target    m* = 1.50, a CONSTANT anchor. It does not drift
//             with observations; changing it is a manual review
//             decision (quarterly / protocol-structure change);
//   control   m_ctl, the multiplier internal cost accrual uses,
//             driven by a feedback law so the cumulative gap
//             actually clears instead of leaving a steady-state
//             error (pure observation / proportional-only slope
//             can never pull the ledger flat):
//
//   D        = Σ actual exit − Σ (m_ctl_prev × user bytes)
//   corr     = clamp(Kp·(m_obs_smoothed − m*) + D / U, ±0.05)
//   m_sugg   = m* + corr                     (today's suggestion)
//   m_applied= median(m_sugg of last 3 days) (window stability:
//              a one-day spike never moves the control value;
//              only a sustained shift passes the median)
//   m_ctl    = clamp(m_applied, slope-limited, [1.05, 1.55])
//
// Kp = 0.5 reacts to trend; the integral term D/U amortizes the
// cumulative gap over the expected user volume U of the next
// amortization window, so D → 0 over time. The correction term
// is clamped on its own to ±0.05 so no single day's suggestion
// can leave [1.45, 1.55]; the hard clamp [1.05, 1.55] remains
// the outer safety bound -- hitting it persistently means the
// anchor or metering is wrong and a human must look, not that
// the clamp should move.
//
// Slope is asymmetric: up at most +0.02/day, down at most
// −0.01/day (cost accrual may rise faster than it falls, so a
// transient dip cannot under-accrue). Deadband: when the
// smoothed observation is within ±0.01 of the anchor AND the
// integral correction is negligible (|D|/U ≤ 0.002), the
// control value is exactly the anchor -- no jitter around it.
// Anti-windup (conditional integration): while the applied
// value is saturated (slope limit or hard clamp, including a
// previous control already at the bound) and today's gap delta
// would push D further in the saturated direction, D pauses
// accumulation for the day; a delta that unwinds D always
// accumulates. Anomalous days freeze m_ctl and likewise pause
// integral accumulation so dirty data cannot drag the
// multiplier.
//
// Yellow band (deviation 0.03-0.08, Yi ruling 2027-01-01):
// the correction layer (m_ctl - m*) may only converge toward
// the anchor, never expand -- the applied control is clamped
// into the segment between the previous control and the
// anchor. Green days adjust freely under the slope limits;
// red/frozen handling lives in the billing layer split
// (slope-billing.mjs): the base layer at the anchor always
// bills under enforce, only the correction layer pauses.

// Amendment (Yi ruling 2027-01-01 23:23 PST, plan a): the
// anchor is raised 1.20 -> 1.50 and the hard clamp ceiling
// 1.40 -> 1.55 in the SAME change. They must move together:
// with the anchor above the old ceiling, the base layer of
// computeSlopeBillingSplit computes null and slope billing
// stops entirely (no safe intermediate state). No pinning
// mechanism is added and the control law is unchanged: at
// the observed ~1.39 the law suggests ~1.45 and the control
// value converges there (+0.02/day slope), NOT to 1.500.
// What bills at 1.50 from deploy day is the BASE layer (the
// anchor), which always bills under enforce; the correction
// layer keeps following the band rules (red pauses it). A
// control value of ~1.45 after this change is the accepted
// plan-a semantics, not a bug.
export const COST_MULTIPLIER_TARGET = 1.50;
export const COST_MULTIPLIER_KP = 0.5;
export const COST_MULTIPLIER_SLOPE_UP_PER_DAY = 0.02;
export const COST_MULTIPLIER_SLOPE_DOWN_PER_DAY = 0.01;
// Back-compat alias: the former symmetric limit is the up limit.
export const COST_MULTIPLIER_SLOPE_LIMIT_PER_DAY =
  COST_MULTIPLIER_SLOPE_UP_PER_DAY;
export const COST_MULTIPLIER_CORRECTION_LIMIT = 0.05;
export const COST_MULTIPLIER_DEADBAND_OBSERVED = 0.01;
export const COST_MULTIPLIER_DEADBAND_GAP_RATIO = 0.002;
export const COST_MULTIPLIER_SUGGESTION_WINDOW_DAYS = 3;
export const COST_MULTIPLIER_MIN = 1.05;
export const COST_MULTIPLIER_MAX = 1.55;
export const COST_MULTIPLIER_GREEN_BAND = 0.03;
export const COST_MULTIPLIER_YELLOW_BAND = 0.08;
export const COST_MULTIPLIER_OBSERVED_MIN = 0.90;
export const COST_MULTIPLIER_OBSERVED_MAX = 1.60;
// Below this daily user volume the observed ratio is noise
// (system traffic dominates); freeze instead of reacting.
export const COST_MULTIPLIER_MIN_USER_BYTES = 10_000_000;
// A first / half-covered day (node joined mid-day, collector
// coverage far from a full day) is not a measurement: judgement
// freezes as 'insufficient_sample' -- a neutral state distinct
// from 'frozen' (dirty/anomalous data) -- until a full day with
// sufficient coverage exists. Coverage thresholds live in
// metering-health.mjs; this module only takes the verdict.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Yellow-band convergence clamp (Yi ruling 2027-01-01): the
// applied control is clamped into the segment between the
// previous control and the anchor, so |control - target| can
// shrink or hold but never grow. Extracted as a pure function
// because the operator-override cap in metering-health.mjs must
// apply the EXACT same formula when it caps a red result at
// yellow -- one formula, one home, no copied second version.
export function convergeControlToAnchor(
  control, previousControl, target = COST_MULTIPLIER_TARGET,
) {
  const value = Number(control);
  const prev = Number.isFinite(Number(previousControl))
    ? Number(previousControl) : target;
  if (!Number.isFinite(value)) return prev;
  return prev >= target
    ? clamp(value, target, prev)
    : clamp(value, prev, target);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Pure control step for one reconciled day (unit-tested).
// Inputs are byte counts for the day plus the rolling window
// totals (including today) used for smoothing and amortization.
// previousSuggestions carries the raw suggestions of the prior
// days (oldest first; only the last two are read, so the median
// spans at most 3 days including today). Returns the row fields
// persisted on the reconciliation table plus today's raw
// suggestion, which the caller feeds back as history tomorrow.
export function costMultiplierStep({
  userBytes, exitBytes,
  windowUserBytes, windowExitBytes,
  previousControl = COST_MULTIPLIER_TARGET,
  previousGapBytes = 0,
  previousSuggestions = [],
  frozen = false,
  insufficientSample = false,
  target = COST_MULTIPLIER_TARGET,
} = {}) {
  const user = Number(userBytes) || 0;
  const exit = Number(exitBytes) || 0;
  const prevControl = Number.isFinite(Number(previousControl))
    ? Number(previousControl) : target;
  const prevGap = Number(previousGapBytes) || 0;
  const observed = user > 0 ? exit / user : null;
  const windowUser = Number(windowUserBytes) || 0;
  const windowExit = Number(windowExitBytes) || 0;
  const smoothed = windowUser > 0 ? windowExit / windowUser : observed;
  const history = (Array.isArray(previousSuggestions)
    ? previousSuggestions : [])
    .map(Number).filter(Number.isFinite)
    .slice(-(COST_MULTIPLIER_SUGGESTION_WINDOW_DAYS - 1));

  const freeze = frozen
    || user < COST_MULTIPLIER_MIN_USER_BYTES
    || observed === null
    || observed < COST_MULTIPLIER_OBSERVED_MIN
    || observed > COST_MULTIPLIER_OBSERVED_MAX
    || windowUser < COST_MULTIPLIER_MIN_USER_BYTES;
  // Gap that would accrue today at yesterday's control value.
  // Recorded even when frozen (visibility), but frozen days do
  // not add it to the cumulative integral.
  const gapDeltaBytes = Math.round(exit - prevControl * user);
  if (insufficientSample || freeze) {
    return {
      costMultiplierObserved: observed,
      costMultiplierTarget: target,
      costMultiplierControl: prevControl,
      // No suggestion on a frozen day: it must not enter the
      // 3-day median history, or empty/frozen days would block
      // the first real measurement from ever applying.
      costMultiplierSuggested: null,
      cumulativeGapBytes: prevGap,
      gapDeltaBytes,
      // Insufficient coverage is the more specific root cause
      // and wins the label: a half day is not dirty data, it is
      // simply not a full measurement yet (never red/yellow).
      multiplierStatus: insufficientSample
        ? "insufficient_sample" : "frozen",
    };
  }

  // One evaluation of the law for a given cumulative gap. Run
  // twice at most: once with today's delta accumulated, and --
  // only when saturated in the delta's direction -- again with
  // D held at yesterday's value (conditional integration).
  const evaluate = (cumulativeGapBytes) => {
    const correction = clamp(
      COST_MULTIPLIER_KP * (smoothed - target)
        + cumulativeGapBytes / windowUser,
      -COST_MULTIPLIER_CORRECTION_LIMIT,
      COST_MULTIPLIER_CORRECTION_LIMIT);
    const suggested = target + correction;
    const applied = median([...history, suggested]);
    const slopeLimited = clamp(
      applied,
      prevControl - COST_MULTIPLIER_SLOPE_DOWN_PER_DAY,
      prevControl + COST_MULTIPLIER_SLOPE_UP_PER_DAY);
    const control = clamp(
      slopeLimited, COST_MULTIPLIER_MIN, COST_MULTIPLIER_MAX);
    return { correction, suggested, applied, control };
  };

  const tentativeGapBytes = prevGap + gapDeltaBytes;
  const deviation = Math.abs(smoothed - target);
  const multiplierStatus = deviation <= COST_MULTIPLIER_GREEN_BAND
    ? "green"
    : deviation <= COST_MULTIPLIER_YELLOW_BAND ? "yellow" : "red";

  // Deadband: observation on the anchor and a negligible
  // integral correction -- control is exactly the anchor.
  if (deviation <= COST_MULTIPLIER_DEADBAND_OBSERVED
      && Math.abs(tentativeGapBytes) / windowUser
        <= COST_MULTIPLIER_DEADBAND_GAP_RATIO) {
    return {
      costMultiplierObserved: observed,
      costMultiplierTarget: target,
      costMultiplierControl: target,
      costMultiplierSuggested: target,
      cumulativeGapBytes: tentativeGapBytes,
      gapDeltaBytes,
      multiplierStatus,
    };
  }

  let cumulativeGapBytes = tentativeGapBytes;
  let result = evaluate(cumulativeGapBytes);
  const saturatedUp = result.applied
      > prevControl + COST_MULTIPLIER_SLOPE_UP_PER_DAY
    || result.applied > COST_MULTIPLIER_MAX
    || prevControl >= COST_MULTIPLIER_MAX;
  const saturatedDown = result.applied
      < prevControl - COST_MULTIPLIER_SLOPE_DOWN_PER_DAY
    || result.applied < COST_MULTIPLIER_MIN
    || prevControl <= COST_MULTIPLIER_MIN;
  if ((saturatedUp && gapDeltaBytes > 0)
      || (saturatedDown && gapDeltaBytes < 0)) {
    // Anti-windup: D pauses while saturated in its own
    // direction; the law re-evaluates on yesterday's D.
    cumulativeGapBytes = prevGap;
    result = evaluate(cumulativeGapBytes);
  }
  if (multiplierStatus === "yellow") {
    // Yellow band (Yi ruling 2027-01-01): billing continues in
    // full, but the correction layer may only converge toward
    // the anchor, never expand. The applied control is clamped
    // into the segment between yesterday's control and the
    // anchor, so |control - target| can shrink or hold but
    // never grow on a yellow day. The raw suggestion still
    // enters the median history unconstrained -- only the
    // applied value is direction-limited.
    result = {
      ...result,
      control: convergeControlToAnchor(result.control, prevControl, target),
    };
  }
  return {
    costMultiplierObserved: observed,
    costMultiplierTarget: target,
    costMultiplierControl: result.control,
    costMultiplierSuggested: result.suggested,
    cumulativeGapBytes,
    gapDeltaBytes,
    multiplierStatus,
  };
}
