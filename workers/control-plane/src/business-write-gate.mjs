// Money-batch production gate (Yi ruling 2026-12-08, recommended
// option 2): server-side D1 write-authority/epoch verification.
// Mis-opened or half-open configuration fails closed with zero
// writes; there is no fallback to BWH and no dual write.
//
// Worker fencing batch 4 (design 2026-12-11, §3.2/§3.4, D6): the gate
// reads the GLOBAL authority row (platform_writer_authority_global,
// migration 0020, batch 2 module), never the Agent singleton row
// (platform_writer_authority, epoch 3). The epoch is injected from
// the global row value only: BUSINESS_WRITE_EXPECTED_EPOCH is no
// longer read -- there is no hardcoded or env-pinned epoch any more.
// An empty global table (takeover not done yet) fails closed; no
// default epoch is ever returned. The Agent row and the Agent
// receipt protocol are untouched by this gate.
//
// Modes (BUSINESS_WRITE_ISOLATION_MODE):
// - "synthetic_only": existing isolated slice. Requires the D1
//   checkout_candidate_marker synthetic_only row.
// - "production": allowProduction routes only. Requires ALL
//   of: BUSINESS_WRITE_PRODUCTION_ENABLED="true",
//   MONEY_PAYMENT_PROVIDER="xsd" (production provider evidence:
//   BWH PLATFORM_XSD_PAYMENT_ENABLED=true, PayPal/ChaoJiPay false),
//   per-domain switch also "true" (see below), the GLOBAL D1
//   authority row authority=D1 phase=D1_ACTIVE, and no synthetic
//   marker row in the bound D1.
// Anything else (unset, typo, half-open, authority mismatch) throws
// and the caller must not write. The epoch-fenced batch gate still
// re-checks authority atomically at write time.
//
// DEPLOY RED LINE (batch 4): this code must NOT be deployed to
// production before the takeover completes. The production global
// table is still empty, so after this batch the money gate
// fail-closes every production write. Deployment waits for batch 5
// (Staging verification) plus a separately authorized production
// takeover.

import { WriterAuthorityGlobalRepository, WriterAuthorityGlobalError } from "./writer-authority-global.mjs";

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
    throw new WriterAuthorityGlobalError("writer_authority_global_unavailable");
  }
  // Global row only. currentWritableGlobalEpoch fails closed unless the
  // row exists and reads D1/D1_ACTIVE: an empty table (takeover not
  // done) throws writer_authority_global_unavailable, any other
  // phase/authority throws writer_authority_global_not_d1. No env
  // epoch is consulted (D6: BUSINESS_WRITE_EXPECTED_EPOCH removed);
  // the returned epoch is the row value, nothing else.
  const epoch = await new WriterAuthorityGlobalRepository(db).currentWritableGlobalEpoch();
  await assertGateMarker(db, gateMode);
  return { mode: gateMode, epoch };
}
