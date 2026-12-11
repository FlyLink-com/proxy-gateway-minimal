// Support Center D1 single-write gate (FL-SUPPORT-CENTER-002 ruling B-02).
//
// The production switch SUPPORT_WRITE_PRODUCTION_ENABLED is an independent
// per-domain switch (same pattern as REFERRAL/METERING/REFUND_* in
// business-write-gate.mjs): default off. It is ANDed with the epoch fence,
// the Cognito authentication and the Support capability check — all four
// must pass before any Support write reaches D1.
//
// Modes (BUSINESS_WRITE_ISOLATION_MODE, shared with the money gate):
// - "synthetic_only": isolated slice / local verification. The write epoch
//   is server-injected from the D1 authority row (currentWritableEpoch);
//   the production switch is not consulted because no production D1 is
//   bound in this mode. This is the mode the local tests and the isolated
//   deployment rehearsal run in.
// - "production": requires ALL of BUSINESS_WRITE_PRODUCTION_ENABLED="true"
//   AND SUPPORT_WRITE_PRODUCTION_ENABLED="true" AND D1 authority
//   D1_ACTIVE at the current epoch. When SUPPORT_WRITE_EXPECTED_EPOCH is
//   set it must match exactly. A synthetic marker row in the bound D1 is
//   an authority mismatch. Anything else fails closed with
//   SupportWriteGateError("support_write_not_enabled") and the caller must
//   not write.
// Support has no synthetic marker table of its own, so the marker check
// reuses the money slice's checkout_candidate_marker defensively: a
// missing table means a clean production D1 (per business-write-gate.mjs),
// a present row in production mode is contamination.
//
// Staging actual writes require B-02/B-03 verification + approval first;
// this round does NOT perform any Staging write ("就绪、未写入").

import {
  WriterAuthorityRepository,
  WriterAuthorityError,
} from "./writer-authority.mjs";

export class SupportWriteGateError extends Error {
  constructor(code) {
    super(code);
    this.name = "SupportWriteGateError";
    this.code = code;
  }
}

function fail(code) {
  throw new SupportWriteGateError(code);
}

export async function resolveSupportWriteGate(env) {
  const db = env?.CONTROL_DB;
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    throw new WriterAuthorityError("writer_authority_unavailable");
  }
  const mode = env?.BUSINESS_WRITE_ISOLATION_MODE;
  if (mode === "synthetic_only") {
    const epoch = await new WriterAuthorityRepository(db).currentWritableEpoch();
    return { mode: "synthetic", epoch };
  }
  if (mode === "production") {
    if (
      env.BUSINESS_WRITE_PRODUCTION_ENABLED !== "true" ||
      env.SUPPORT_WRITE_PRODUCTION_ENABLED !== "true"
    ) {
      fail("support_write_not_enabled");
    }
    const epoch = await new WriterAuthorityRepository(db).currentWritableEpoch();
    const expected = env.SUPPORT_WRITE_EXPECTED_EPOCH;
    if (expected !== undefined && expected !== "") {
      if (
        typeof expected !== "string" ||
        !/^[1-9][0-9]{0,9}$/.test(expected) ||
        Number(expected) !== epoch
      ) {
        fail("support_write_gate_mismatch");
      }
    }
    // Any marker row in a production-bound D1 is contamination.
    let marker = null;
    let markerTableMissing = false;
    try {
      marker = await db
        .prepare("SELECT mode FROM checkout_candidate_marker WHERE singleton = 1")
        .first();
    } catch {
      markerTableMissing = true;
    }
    if (!markerTableMissing && marker !== null && marker !== undefined) {
      fail("support_write_gate_mismatch");
    }
    return { mode: "production", epoch };
  }
  fail("support_write_not_enabled");
}
