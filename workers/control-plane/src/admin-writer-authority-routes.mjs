// Admin global writer-authority transition route (Worker fencing design
// 2026-12-11, §3.2; batch 3). The single internal path that can move the
// D1 global authority row (platform_writer_authority_global, migration
// 0020). It performs NO transition by itself on deploy: every gate below
// must pass, and the D1 trigger remains the backstop for any illegal
// transition that slips past the route's own checks.
//
// Admission (all required -- a missing one refuses, nothing is written):
//   1. Admin Cognito authentication + fresh MFA (15 minutes) with the
//      wallet.write scope, via requireAdminMoneySession (admin-auth.mjs:
//      pool MFA ON + fresh auth_time is the MFA evidence). Tests inject
//      sessionValidator the same way admin-money-routes does; the fresh-MFA
//      unit itself is covered by admin-auth-bff.test.mjs.
//   2. Write gate WRITER_AUTHORITY_WRITE_ENABLED = "true" (new env,
//      default closed: unset or any other value refuses with 503).
//   3. Request body carries a coordinator receipt (transitionId /
//      approver / freezeDigest / snapshotDigest / bwh snapshot) and an
//      explicit from -> to transition (legal pair, epoch +1, authority
//      matching phase).
//   4. Cross-check before the write: the live D1 global row (re-read
//      through the batch 2 module) must equal `from`. At the switch point
//      the coordinator-attested BWH snapshot must also equal `from`, and
//      the seed row's receiptRef must equal the receipt freezeDigest --
//      before the switch BWH is still the source of truth. Route B
//      (Yi 2026-12-12) seeds D1/RECOVERY/20, so the switch point is
//      RECOVERY -> D1_ACTIVE while the global gate is still at its
//      initial 0 (no money write has ever been accepted under the
//      global domain: the takeover activation). The gate condition is
//      what separates takeover activation from an ordinary post-takeover
//      recovery (RECOVERY -> D1_ACTIVE after the gate has advanced),
//      which must NOT require BWH equality: after the switch BWH stays a
//      RECOVERY/20 mirror and no longer tracks D1 epochs. FROZEN ->
//      D1_ACTIVE keeps the cross-check unconditionally (unreachable
//      under route B, but never weaker if a FROZEN row ever exists).
//      Later transitions record the BWH snapshot in the log for audit
//      without requiring equality.
//   5. The transition itself is an atomic compare-and-swap UPDATE pinned
//      on the from-state, then re-read to prove it landed. The D1
//      transition trigger aborts any illegal move the route missed.
//
// Coordinator log: every transition returns a hash-chained log entry in
// the coordinator-log shape (transitionId, from/to, receiptRef, gateRefs
// summary, createdAt, previousDigest, receiptDigest), reusing the
// server-side coordinator pattern (d1-card9-freeze-drain-coordinator.mjs:
// the digest commits to the previous receipt; the chain head here is the
// row's receiptRef before this transition). The Worker holds no
// coordinator-log table, so the entry is returned to the calling
// coordinator, which appends it to its durable log. No BWH row is read
// here: the Worker cannot open BWH SQLite -- the BWH snapshot arrives
// inside the coordinator receipt, attested by the coordinator that read
// it, and is cross-checked against the live D1 row above.
//
// Mounted on the Admin face only (POST
// /api/admin/writer-authority/global/transition, dispatched in index.mjs
// before the generic GET-only /api/admin/* branch). Not exposed publicly,
// and it never touches the Agent domain (epoch 3), business write routes,
// or verifyTarget.

import { requireAdminMoneySession } from "./admin-auth.mjs";
import { bareError, exactKeys, jsonResponse, readJsonBody } from "./admin-backend-shared.mjs";
import { sha256Hex } from "./digests.mjs";
import {
  WriterAuthorityGlobalError,
  WriterAuthorityGlobalRepository,
} from "./writer-authority-global.mjs";

export const WRITER_AUTHORITY_WRITE_FLAG = "WRITER_AUTHORITY_WRITE_ENABLED";
export const WRITER_AUTHORITY_GLOBAL_TRANSITION_PATH =
  "/api/admin/writer-authority/global/transition";

const HEX64 = /^[0-9a-f]{64}$/;
const REF = /^[A-Za-z0-9._:-]{1,128}$/;
const APPROVER = /^[^\u0000-\u001f\u007f]{1,128}$/;

const AUTHORITY_BY_PHASE = Object.freeze({
  BWH_ACTIVE: "BWH",
  FROZEN: "BWH",
  D1_ACTIVE: "D1",
  RECOVERY: "D1",
});

// The five legal transitions, mirroring the 0020 trigger verbatim.
const LEGAL_TRANSITIONS = new Set([
  "BWH_ACTIVE->FROZEN",
  "FROZEN->BWH_ACTIVE",
  "FROZEN->D1_ACTIVE",
  "D1_ACTIVE->RECOVERY",
  "RECOVERY->D1_ACTIVE",
]);

function isState(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.hasOwn(AUTHORITY_BY_PHASE, value.phase)
    && value.authority === AUTHORITY_BY_PHASE[value.phase]
    && Number.isSafeInteger(value.epoch) && value.epoch >= 1
    && value.epoch <= 2147483647;
}

function sameState(a, b) {
  return a.authority === b.authority && a.phase === b.phase && a.epoch === b.epoch;
}

function validateReceipt(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)
      || !exactKeys(receipt,
        ["transitionId", "approver", "freezeDigest", "snapshotDigest", "bwh"])
      || typeof receipt.transitionId !== "string" || !REF.test(receipt.transitionId)
      || typeof receipt.approver !== "string" || !APPROVER.test(receipt.approver)
      || typeof receipt.freezeDigest !== "string" || !HEX64.test(receipt.freezeDigest)
      || typeof receipt.snapshotDigest !== "string" || !HEX64.test(receipt.snapshotDigest)
      || !isState(receipt.bwh)) {
    return null;
  }
  return {
    transitionId: receipt.transitionId,
    approver: receipt.approver,
    freezeDigest: receipt.freezeDigest,
    snapshotDigest: receipt.snapshotDigest,
    bwh: {
      authority: receipt.bwh.authority,
      phase: receipt.bwh.phase,
      epoch: receipt.bwh.epoch,
    },
  };
}

// Returns { receipt, from, to } or null. The route refuses malformed or
// illegal transitions before any read of the live row.
export function validateGlobalTransitionBody(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || !exactKeys(parsed, ["receipt", "from", "to"])) {
    return null;
  }
  const receipt = validateReceipt(parsed.receipt);
  if (!receipt || !isState(parsed.from) || !isState(parsed.to)) return null;
  const from = { authority: parsed.from.authority, phase: parsed.from.phase, epoch: parsed.from.epoch };
  const to = { authority: parsed.to.authority, phase: parsed.to.phase, epoch: parsed.to.epoch };
  if (to.epoch !== from.epoch + 1) return null;
  if (!LEGAL_TRANSITIONS.has(`${from.phase}->${to.phase}`)) return null;
  return { receipt, from, to };
}

// Coordinator-log entry for one transition, in the server coordinator's
// hash-chained shape. previousDigest is the row's receiptRef before this
// transition (the chain head); receiptDigest commits to every field.
// Pure and deterministic given its inputs, so tests can pin it exactly.
export async function buildGlobalTransitionLogEntry({
  previousDigest, transitionId, from, to, receiptRef, gateRefs, createdAt,
} = {}) {
  if (typeof previousDigest !== "string" || typeof transitionId !== "string"
      || !isState(from) || !isState(to)
      || typeof receiptRef !== "string"
      || !gateRefs || typeof gateRefs !== "object"
      || typeof createdAt !== "string") {
    throw new WriterAuthorityGlobalError("writer_authority_global_unavailable");
  }
  const entry = {
    transitionId,
    from: { authority: from.authority, phase: from.phase, epoch: from.epoch },
    to: { authority: to.authority, phase: to.phase, epoch: to.epoch },
    receiptRef,
    gateRefs: { acceptedEpoch: gateRefs.acceptedEpoch, globalEpoch: gateRefs.globalEpoch },
    createdAt,
    previousDigest,
  };
  const receiptDigest = await sha256Hex(JSON.stringify(entry));
  return { ...entry, receiptDigest };
}

export async function handleAdminWriterAuthorityGlobalTransition(request, env, options = {}) {
  if (request.method !== "POST") return bareError(405, "method_not_allowed");
  if (!env?.CONTROL_DB) return bareError(503, "source_unavailable");
  // Gate first (fail closed with zero writes), mirroring
  // admin-money-routes gateAndSession: the write gate is checked before
  // the session so a closed gate never reaches authentication.
  if (env?.[WRITER_AUTHORITY_WRITE_FLAG] !== "true") {
    return bareError(503, "writer_authority_write_not_enabled");
  }
  const session = options?.sessionValidator
    ? await options.sessionValidator(request, env)
    : await requireAdminMoneySession(request, env, options);
  if (session.response) return session.response;
  const actor = session.actor;

  const parsed = await readJsonBody(request);
  const transition = validateGlobalTransitionBody(parsed);
  if (!transition) return bareError(400, "invalid_body");
  const { receipt, from, to } = transition;

  const repo = new WriterAuthorityGlobalRepository(env.CONTROL_DB);
  let current;
  try {
    current = await repo.currentGlobalWithReceipt();
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) {
      return bareError(503, "writer_authority_global_unavailable");
    }
    return bareError(503, "source_unavailable");
  }
  if (!sameState(current, from)) {
    return bareError(409, "writer_authority_global_state_mismatch");
  }

  let gateRow;
  try {
    gateRow = await env.CONTROL_DB.prepare(
      "SELECT accepted_epoch FROM platform_writer_gate_global WHERE singleton = 1",
    ).first();
  } catch {
    return bareError(503, "source_unavailable");
  }
  if (!gateRow || !Number.isSafeInteger(gateRow.accepted_epoch)) {
    return bareError(503, "source_unavailable");
  }

  // Switch-point cross-check (see header): BWH is the source of truth
  // until the takeover activation lands. Route B activation is
  // RECOVERY -> D1_ACTIVE with the gate still at its initial 0; an
  // ordinary recovery after the gate has advanced is not activation.
  const isActivation = to.phase === "D1_ACTIVE" && (
    from.phase === "FROZEN" ||
    (from.phase === "RECOVERY" && gateRow.accepted_epoch === 0)
  );
  if (isActivation) {
    if (!sameState(receipt.bwh, from) || current.receiptRef !== receipt.freezeDigest) {
      return bareError(409, "writer_authority_global_crosscheck_mismatch");
    }
  }

  const now = options?.now ?? Date.now();
  const changedAt = new Date(now).toISOString();
  try {
    await env.CONTROL_DB.batch([
      env.CONTROL_DB.prepare(
        "UPDATE platform_writer_authority_global SET authority = ?, phase = ?, epoch = ?, changed_at = ? " +
        "WHERE singleton = 1 AND authority = ? AND phase = ? AND epoch = ?",
      ).bind(to.authority, to.phase, to.epoch, changedAt,
        from.authority, from.phase, from.epoch),
    ]);
  } catch (error) {
    const message = String(error?.message ?? "");
    if (message.includes("writer_authority_global_transition_denied")) {
      return bareError(409, "writer_authority_global_transition_denied");
    }
    return bareError(503, "source_unavailable");
  }
  // Re-read to prove the transition landed: a 0-row compare-and-swap
  // (state moved under us) succeeds silently at the batch level, so only
  // the re-read distinguishes it from a real move.
  let landed;
  try {
    landed = await repo.currentGlobalWithReceipt();
  } catch {
    return bareError(503, "source_unavailable");
  }
  if (!sameState(landed, to)) {
    return bareError(409, "writer_authority_global_state_mismatch");
  }

  const gateRefs = { acceptedEpoch: gateRow.accepted_epoch, globalEpoch: to.epoch };
  const coordinatorLog = await buildGlobalTransitionLogEntry({
    previousDigest: current.receiptRef,
    transitionId: receipt.transitionId,
    from,
    to,
    receiptRef: receipt.freezeDigest,
    gateRefs,
    createdAt: changedAt,
  });
  return jsonResponse(200, {
    ok: true,
    transition: {
      transitionId: receipt.transitionId,
      from,
      to,
      approver: receipt.approver,
      actor: actor?.accountRef ?? null,
    },
    coordinatorLog,
    gate: gateRefs,
  });
}
