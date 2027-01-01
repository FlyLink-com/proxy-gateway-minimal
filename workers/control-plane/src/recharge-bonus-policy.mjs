// Recharge bonus ladder (充值赠送阶梯, 2027-01-01, Yi 定版).
//
// A recharge grants, on top of the paid_coins the user bought,
// bonus_coins from a per-offer ladder. The ladder has two
// sources, resolved at exactly one point
// (effectiveBonusCoinUnits below):
//   1. the env catalog default: `bonusCoinUnits` inside each
//      RECHARGE_OFFER_CATALOG_JSON item (launch ladder:
//      10 -> 0, 30 -> 3, 50 -> 5, 100 -> 15, 200 -> 40,
//      300 -> 60 Coins);
//   2. an Admin policy override: the latest version row per
//      offer in platform_recharge_bonus_policy (migration 0055,
//      versioned append-only, modelled on
//      platform_referral_policies / publishReferralPolicyIsolated).
// Effective value = policy override ?? env default ?? 0. The
// effective value is what the catalog projection displays (when
// enabled) and what order creation pins into the order snapshot
// (expected_bonus_coin_units); crediting only ever reads the
// snapshot, so ladder edits never rewrite in-flight orders.
//
// Master switch: RECHARGE_BONUS_ENABLED. Anything other than
// the exact string "true" is OFF, and off is byte-equivalent to
// pre-ladder behaviour: the projection omits the bonusCoinUnits
// key entirely (the Portal client parses offers with an exact
// key set -- a present-but-zero key would fail the whole
// catalog closed), snapshots pin 0, and no bonus credit segment
// is assembled. Admin policy reads/writes are NOT gated by the
// switch, so the ladder can be prepared while it is off.
//
// Bonus lot validity: 90 days from credit, a recharge-bonus
// specific constant (Yi ruling). The pre-existing bonus sources
// keep their own 7-day constants (giftcard GIFTCARD_LIMITS,
// welcome bonus); do not unify them here.

import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import {
  WriterAuthorityGlobalRepository, WriterAuthorityGlobalError,
} from "./writer-authority-global.mjs";
import { assertGateMarker, markerGuardSql } from "./business-write-gate.mjs";

export const RECHARGE_BONUS_VALIDITY_DAYS = 90;
export const RECHARGE_BONUS_SOURCE_TYPE = "recharge_bonus_grant";
export const RECHARGE_BONUS_POLICY_REF = "recharge_bonus";

const OFFER_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function reject(code) { throw Object.assign(new Error(code), { code }); }

export function rechargeBonusEnabled(env) {
  return env?.RECHARGE_BONUS_ENABLED === "true";
}

export function isValidBonusCoinUnits(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// The single resolution point for the effective ladder value.
// envDefault: the catalog item's bonusCoinUnits (already
// validated by the projection; anything unusable counts as 0).
// policyOverride: the latest Admin policy value for the offer,
// or null/undefined when no override row exists.
export function effectiveBonusCoinUnits(envDefault, policyOverride) {
  if (isValidBonusCoinUnits(policyOverride)) return policyOverride;
  if (isValidBonusCoinUnits(envDefault)) return envDefault;
  return 0;
}

// Latest policy override per offer, as a Map<offerRef, units>.
// Fail-open by design (payment-circuit read precedent): any
// storage problem -- including a pre-0055 database without the
// policy table -- yields an empty map and the catalog / order
// paths fall back to env defaults instead of failing closed.
export async function loadRechargeBonusOverrides(db) {
  const overrides = new Map();
  if (!db) return overrides;
  try {
    const { results } = await db.prepare(
      `SELECT offer_ref, bonus_coin_units FROM platform_recharge_bonus_policy
        WHERE (offer_ref, version) IN (
          SELECT offer_ref, MAX(version) FROM platform_recharge_bonus_policy
          GROUP BY offer_ref)`,
    ).all();
    for (const row of results ?? []) {
      if (typeof row?.offer_ref === "string"
          && isValidBonusCoinUnits(row.bonus_coin_units)) {
        overrides.set(row.offer_ref, row.bonus_coin_units);
      }
    }
  } catch { /* fail-open: env defaults govern */ }
  return overrides;
}

// Latest policy row per offer (Admin read surface). Unlike the
// projection loader this does not swallow storage errors: an
// Admin read that cannot see the policy table must say so.
export async function listRechargeBonusPolicy(db) {
  const { results } = await db.prepare(
    `SELECT policy_ref, offer_ref, version, bonus_coin_units,
            updated_by, created_at
       FROM platform_recharge_bonus_policy
      WHERE (offer_ref, version) IN (
        SELECT offer_ref, MAX(version) FROM platform_recharge_bonus_policy
        GROUP BY offer_ref)
      ORDER BY offer_ref ASC`,
  ).all();
  return (results ?? []).map((row) => ({
    offerRef: row.offer_ref,
    bonusCoinUnits: row.bonus_coin_units,
    version: row.version,
    updatedBy: row.updated_by ?? null,
    updatedAt: row.created_at,
  }));
}

// Admin write: publish the next policy version for one offer
// (append-only; effective immediately -- the projection and
// order creation read the policy table on every request, there
// is no cache to invalidate). Epoch-fenced batch, mirroring
// publishReferralPolicyIsolated.
export async function publishRechargeBonusPolicyIsolated({
  db, epoch, offerRef, bonusCoinUnits, actorRef = null, gateMode = "synthetic",
}) {
  try { await assertGateMarker(db, gateMode); }
  catch (error) { reject(error?.code ?? "checkout_isolation_required"); }
  await new WriterAuthorityGlobalRepository(db).assertWritableGlobal(epoch);
  if (typeof offerRef !== "string" || !OFFER_REF.test(offerRef)
      || !isValidBonusCoinUnits(bonusCoinUnits)) {
    reject("recharge_bonus_policy_invalid");
  }
  const maxRow = await db.prepare(
    "SELECT MAX(version) AS version FROM platform_recharge_bonus_policy WHERE offer_ref=?")
    .bind(offerRef).first().catch(() => null);
  const version = (Number.isSafeInteger(maxRow?.version) ? maxRow.version : 0) + 1;
  const at = new Date().toISOString();
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_recharge_bonus_policy
           (policy_ref, offer_ref, version, bonus_coin_units, updated_by, created_at)
         SELECT ?,?,?,?,?,? WHERE ${markerGuardSql(gateMode)}
           AND NOT EXISTS(SELECT 1 FROM platform_recharge_bonus_policy
             WHERE offer_ref=? AND version=?)`,
        RECHARGE_BONUS_POLICY_REF, offerRef, version, bonusCoinUnits,
        actorRef, at, offerRef, version),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    reject("recharge_bonus_policy_conflict");
  }
  return { offerRef, bonusCoinUnits, version, updatedAt: at };
}
