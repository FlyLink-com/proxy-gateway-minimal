// Shared referral policy projection for the Worker: the single
// validPolicy/currentPolicy truth used by both the referral entry
// writes (referral-entry-routes.mjs) and the authenticated profile
// read (business-read-routes.mjs handleMyReferralProfile), so the
// GET profile and POST link responses can never drift apart.

export function validReferralPolicy(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const {
    policyRef, version, effectiveAt, rateBps, rounding,
    attributionDays, confirmationDays,
  } = value;
  if (typeof policyRef !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/.test(policyRef)
      || !Number.isSafeInteger(version) || version < 1
      || typeof effectiveAt !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(effectiveAt)
      || !Number.isSafeInteger(rateBps) || rateBps < 1 || rateBps > 10000
      || (rounding !== "floor" && rounding !== "half_up")
      || !Number.isSafeInteger(attributionDays)
      || attributionDays < 1 || attributionDays > 365
      || !Number.isSafeInteger(confirmationDays)
      || confirmationDays < 0 || confirmationDays > 365) return null;
  return {
    policyRef, version, effectiveAt, rateBps, rounding,
    attributionDays, confirmationDays,
  };
}

export async function currentReferralPolicy(db, at) {
  const row = await db.prepare(
    `SELECT policy_json FROM platform_referral_policies
      WHERE effective_at <= ? ORDER BY effective_at DESC LIMIT 1`,
  ).bind(at).first();
  if (!row) return null;
  try { return validReferralPolicy(JSON.parse(row.policy_json)); } catch { return null; }
}
