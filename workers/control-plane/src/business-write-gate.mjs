// Money-batch production gate (Yi ruling 2026-12-08, recommended
// option 2): server-side D1 write-authority/epoch verification.
// Mis-opened or half-open configuration fails closed with zero
// writes; there is no fallback to BWH and no dual write.
//
// Modes (BUSINESS_WRITE_ISOLATION_MODE):
// - "synthetic_only": existing isolated slice. Requires the D1
//   checkout_candidate_marker synthetic_only row.
// - "production": allowProduction routes only. Requires ALL
//   of: BUSINESS_WRITE_PRODUCTION_ENABLED="true",
//   MONEY_PAYMENT_PROVIDER="xsd" (production provider evidence:
//   BWH PLATFORM_XSD_PAYMENT_ENABLED=true, PayPal/ChaoJiPay false),
//   D1 authority row authority=D1 phase=D1_ACTIVE, no synthetic
//   marker row in the bound D1, and — when
//   BUSINESS_WRITE_EXPECTED_EPOCH is set — an exact epoch match.
// Anything else (unset, typo, half-open, authority mismatch) throws
// and the caller must not write. The epoch-fenced batch gate still
// re-checks authority atomically at write time.

import { WriterAuthorityRepository, WriterAuthorityError } from "./writer-authority.mjs";

export class BusinessWriteGateError extends Error {
  constructor(code) {
    super(code);
    this.name = "BusinessWriteGateError";
    this.code = code;
  }
}

function fail(code) { throw new BusinessWriteGateError(code); }

export const MONEY_PAYMENT_PROVIDER = "xsd";

// SQL guard fragment for epoch-fenced batches. Synthetic keeps the
// atomic marker check. Production D1 has no fixture marker table,
// so the fragment is neutral and authority atomicity comes from the
// epoch fence; synthetic-marker contamination is rejected by
// resolveMoneyWriteGate before any write is attempted.
export function markerGuardSql(gateMode) {
  return gateMode === "production"
    ? "1"
    : `EXISTS(SELECT 1 FROM checkout_candidate_marker
  WHERE singleton=1 AND mode='synthetic_only')`;
}

export async function assertGateMarker(db, gateMode) {
  let marker = null;
  let markerTableMissing = false;
  try {
    marker = await db.prepare(
      "SELECT mode FROM checkout_candidate_marker WHERE singleton=1").first();
  } catch {
    markerTableMissing = true;
  }
  if (gateMode === "production") {
    if (!markerTableMissing && marker !== null && marker !== undefined) {
      // Any marker row (synthetic or unknown) in a production-bound
      // D1 is an authority mismatch: fail closed.
      fail("business_write_gate_mismatch");
    }
    return;
  }
  if (markerTableMissing || marker?.mode !== "synthetic_only") {
    fail("checkout_isolation_required");
  }
}

// Resolve { mode, epoch } or throw. allowProduction=false keeps a
// route synthetic-only even when the deployment is production.
// productionFlag names an
// additional per-domain env switch that must also be exactly
// "true" in production mode (referral batch:
// REFERRAL_WRITE_PRODUCTION_ENABLED; metering takeover:
// METERING_WRITE_PRODUCTION_ENABLED; refund:
// REFUND_WRITE_PRODUCTION_ENABLED; default unset = closed even
// while the money gate is open).
export async function resolveMoneyWriteGate(
  env, { allowProduction = false, productionFlag = null } = {}) {
  const mode = env?.BUSINESS_WRITE_ISOLATION_MODE;
  let gateMode;
  if (mode === "synthetic_only") {
    gateMode = "synthetic";
  } else if (mode === "production") {
    if (!allowProduction
        || env.BUSINESS_WRITE_PRODUCTION_ENABLED !== "true"
        || env.MONEY_PAYMENT_PROVIDER !== MONEY_PAYMENT_PROVIDER
        || (productionFlag !== null && env[productionFlag] !== "true")) {
      fail("business_write_not_enabled");
    }
    gateMode = "production";
  } else {
    fail("business_write_not_enabled");
  }
  const db = env?.CONTROL_DB;
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    throw new WriterAuthorityError("writer_authority_unavailable");
  }
  const authority = await new WriterAuthorityRepository(db).current();
  if (authority.authority !== "D1" || authority.phase !== "D1_ACTIVE") {
    throw new WriterAuthorityError("writer_authority_not_d1");
  }
  const expected = env.BUSINESS_WRITE_EXPECTED_EPOCH;
  if (expected !== undefined && expected !== "") {
    if (typeof expected !== "string" || !/^[1-9][0-9]{0,9}$/.test(expected)
        || Number(expected) !== authority.epoch) {
      fail("business_write_gate_mismatch");
    }
  }
  await assertGateMarker(db, gateMode);
  return { mode: gateMode, epoch: authority.epoch };
}
