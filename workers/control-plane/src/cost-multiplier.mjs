// Dynamic cost multiplier (2026-12-31, Yi ruling).
//
// Internal cost accounting ONLY: this never changes user quota
// deduction. Three distinct values, never conflated:
//   observed  m_obs = actual billed exit (NIC tx) / user ledger,
//             a measured fact;
//   target    m* = 1.20, a CONSTANT anchor. It does not drift
//             with observations; changing it is a manual review
//             decision (quarterly / protocol-structure change);
//   control   m_ctl, the multiplier internal cost accrual uses,
//             driven by a feedback law so the cumulative gap
//             actually clears instead of leaving a steady-state
//             error (pure observation / proportional-only slope
//             can never pull the ledger flat):
//
//   D        = Σ actual exit − Σ (m_ctl_prev × user bytes)
//   m_ctl    = m* + Kp·(m_obs_smoothed − m*) + D / U
//
// Kp = 0.5 reacts to trend; the integral term D/U amortizes the
// cumulative gap over the expected user volume U of the next
// amortization window, so D → 0 over time. Slope is limited to
// ±0.02/day and m_ctl is hard-clamped to [1.05, 1.40]; hitting
// the clamp persistently means the anchor or metering is wrong
// and a human must look, not that the clamp should move.
// Anomalous days freeze m_ctl and pause integral accumulation
// so dirty data cannot drag the multiplier.

export const COST_MULTIPLIER_TARGET = 1.20;
export const COST_MULTIPLIER_KP = 0.5;
export const COST_MULTIPLIER_SLOPE_LIMIT_PER_DAY = 0.02;
export const COST_MULTIPLIER_MIN = 1.05;
export const COST_MULTIPLIER_MAX = 1.40;
export const COST_MULTIPLIER_GREEN_BAND = 0.03;
export const COST_MULTIPLIER_YELLOW_BAND = 0.08;
export const COST_MULTIPLIER_OBSERVED_MIN = 0.90;
export const COST_MULTIPLIER_OBSERVED_MAX = 1.60;
// Below this daily user volume the observed ratio is noise
// (system traffic dominates); freeze instead of reacting.
export const COST_MULTIPLIER_MIN_USER_BYTES = 10_000_000;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Pure control step for one reconciled day (unit-tested).
// Inputs are byte counts for the day plus the rolling window
// totals (including today) used for smoothing and amortization.
// Returns the row fields persisted on the reconciliation table.
export function costMultiplierStep({
  userBytes, exitBytes,
  windowUserBytes, windowExitBytes,
  previousControl = COST_MULTIPLIER_TARGET,
  previousGapBytes = 0,
  frozen = false,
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
  if (freeze) {
    return {
      costMultiplierObserved: observed,
      costMultiplierTarget: target,
      costMultiplierControl: prevControl,
      cumulativeGapBytes: prevGap,
      gapDeltaBytes,
      multiplierStatus: "frozen",
    };
  }
  const cumulativeGapBytes = prevGap + gapDeltaBytes;
  const raw = target
    + COST_MULTIPLIER_KP * (smoothed - target)
    + cumulativeGapBytes / windowUser;
  const slopeLimited = clamp(
    raw,
    prevControl - COST_MULTIPLIER_SLOPE_LIMIT_PER_DAY,
    prevControl + COST_MULTIPLIER_SLOPE_LIMIT_PER_DAY);
  const control = clamp(
    slopeLimited, COST_MULTIPLIER_MIN, COST_MULTIPLIER_MAX);
  const deviation = Math.abs(smoothed - target);
  const multiplierStatus = deviation <= COST_MULTIPLIER_GREEN_BAND
    ? "green"
    : deviation <= COST_MULTIPLIER_YELLOW_BAND ? "yellow" : "red";
  return {
    costMultiplierObserved: observed,
    costMultiplierTarget: target,
    costMultiplierControl: control,
    cumulativeGapBytes,
    gapDeltaBytes,
    multiplierStatus,
  };
}
